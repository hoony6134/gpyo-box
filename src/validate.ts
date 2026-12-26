import { contestShape, electionKey, type ContestJson, type ElectionJson, type KeygenJson, type ShareJson } from "gpyo-crypto";
import { ApiError, badRequest } from "./errors.js";

const HEX = /^[0-9a-f]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
// 선거 id 는 암호 문맥 문자열에 `|` 로 구분되어 들어가므로 글자를 제한한다.
const ID = /^[A-Za-z0-9._-]{1,128}$/;

/** 표 문자열의 길이 상한. 문항의 칸 수가 정해지면 표의 길이도 정해지므로, 넘는 선거는 등록할 때 거부한다. */
export const MAX_BALLOT_CHARS = 200_000;
/**
 * 표 문자열의 길이. 값이 모두 16진 64자라 칸 수만으로 정해진다 (PROTOCOL.md "표의 직렬화").
 * 문항 하나 = 칸마다 410자(암호문 135 + 증명 273 + 쉼표 2) + 142자, 전체 = 그 합 + 5자.
 */
export const ballotChars = (e: Pick<ElectionJson, "contests">): number =>
  5 + e.contests.reduce((n, c) => n + 410 * contestShape(c).cells + 142, 0);

const DENOMINATORS = ["continuing", "valid", "counted"];
const TIE_BREAKS = ["lookback", "stop"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

export const isElectionId = (v: unknown): v is string => typeof v === "string" && ID.test(v);

/**
 * 표 고쳐 내기(재투표)를 받는지. 기본은 받지 않는다.
 * 지금 규약(v1)에서 고쳐 낼 자격은 `token` 과 `signature` 뿐인데, 둘 다 표가 기록되는 순간 공개 게시판에 실린다.
 * 그래서 재투표를 켠 선거에서는 게시판을 읽은 누구나 남의 표를 덮어쓸 수 있다. 투표권이 유권자의 서명 키에 묶이는
 * 규약(v2)이 들어오기 전까지 막아 둔다. 위험을 알고 시험·개발에서만 켜려면 GPYO_BOX_UNSAFE_ALLOW_REVOTE=1.
 */
export const revoteEnabled = (): boolean => process.env.GPYO_BOX_UNSAFE_ALLOW_REVOTE === "1";
/**
 * 한 투표권으로 낼 수 있는 표의 수 (처음 낸 표를 포함한다). 재투표를 받는 경우에만 뜻이 있다.
 * 상한이 없으면 투표권 하나로 게시판을 끝없이 늘릴 수 있고, 그만큼 모든 검증자와 개표 위원의 일이 늘어난다.
 * 기본 5, MAX_REVISIONS 로 2~16 사이에서 바꾼다.
 */
const MAX_REVISIONS = 5;
export const maxRevisions = (): number => {
  const n = Number(process.env.MAX_REVISIONS);
  return Number.isInteger(n) && n >= 2 && n <= 16 ? n : MAX_REVISIONS;
};
export const isToken = (v: unknown): v is string => typeof v === "string" && HEX64.test(v);
export const isHex = (v: unknown, maxLen: number): v is string => typeof v === "string" && v.length > 0 && v.length <= maxLen && v.length % 2 === 0 && HEX.test(v);

export function parseTime(v: unknown): Date {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(v)) throw badRequest("시각은 ISO 8601 이어야 합니다.");
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest("시각은 ISO 8601 이어야 합니다.");
  return d;
}

/**
 * ElectionJson 을 정해진 필드만 남긴 모양으로 다시 만든다(모르는 필드는 버린다).
 * DB(jsonb)가 키 순서를 바꾸므로 읽을 때도 이 함수를 거쳐 같은 모양으로 돌려준다.
 */
export function normalizeElection(raw: unknown, id: string): ElectionJson {
  const bad = (what: string) => new ApiError(400, "BAD_ELECTION", `선거 정보가 올바르지 않습니다: ${what}`);
  if (!isObj(raw)) throw bad("형식");
  if (raw.id !== id) throw bad("id 가 경로와 다릅니다");
  if (raw.title !== undefined && !str(raw.title, 500)) throw bad("제목");
  if (typeof raw.allowRevote !== "boolean") throw bad("allowRevote");
  if (!Array.isArray(raw.contests) || raw.contests.length < 1 || raw.contests.length > 64) throw bad("문항 수");
  const contests = raw.contests.map((c: unknown): ContestJson => {
    if (!isObj(c) || (c.title !== undefined && !str(c.title, 500))) throw bad("문항");
    if (!Array.isArray(c.options) || c.options.length < 1 || c.options.length > 128 || !c.options.every((o) => str(o, 500))) throw bad("선택지");
    const base = { ...(c.title !== undefined ? { title: c.title as string } : {}), options: c.options as string[] };
    const ranked = ["depth", "allowBlank", "denominator", "tieBreak"].filter((k) => c[k] !== undefined);
    // 단일 선택 문항은 예전과 똑같은 모양으로 둔다 (type 이 없는 기록이 그대로 검증되게).
    if (c.type === undefined || c.type === "choice") {
      if (ranked.length) throw bad("단일 선택 문항에 순위 설정이 있습니다");
      return c.type === undefined ? base : { ...base, type: "choice" };
    }
    if (c.type !== "ranked") throw bad("문항 유형");
    if (c.depth !== undefined && !Number.isInteger(c.depth)) throw bad("순위 수");
    if (c.allowBlank !== undefined && typeof c.allowBlank !== "boolean") throw bad("기권 허용");
    if (c.denominator !== undefined && !DENOMINATORS.includes(c.denominator as string)) throw bad("과반의 분모");
    if (c.tieBreak !== undefined && !TIE_BREAKS.includes(c.tieBreak as string)) throw bad("동률 처리");
    const out: ContestJson = {
      ...base, type: "ranked",
      ...(c.depth !== undefined ? { depth: c.depth as number } : {}),
      ...(c.allowBlank !== undefined ? { allowBlank: c.allowBlank as boolean } : {}),
      ...(c.denominator !== undefined ? { denominator: c.denominator as ContestJson["denominator"] } : {}),
      ...(c.tieBreak !== undefined ? { tieBreak: c.tieBreak as ContestJson["tieBreak"] } : {}),
    };
    try {
      contestShape(out); // 순위 수가 선택지 수를 넘거나 조합이 너무 많으면 거부한다
    } catch {
      throw bad("순위 선택 설정");
    }
    return out;
  });
  if (ballotChars({ contests }) > MAX_BALLOT_CHARS) throw bad("칸이 너무 많아 표가 길이 상한을 넘습니다");
  const ik = raw.issuerKey;
  if (!isObj(ik) || typeof ik.n !== "string" || typeof ik.e !== "string" || !HEX.test(ik.n) || !HEX.test(ik.e) || ik.n.length > 2048 || ik.e.length > 16) throw bad("발급 공개키");
  // 키 방식은 둘 중 하나다: 위원마다 따로 낸 키(trustees, 전원 방식) 또는 끝난 키 생성 의식의 기록(keygen, 문턱 방식).
  if (raw.trustees !== undefined && raw.keygen !== undefined) throw bad("trustees 와 keygen 을 함께 쓸 수 없습니다");
  const keys: Pick<ElectionJson, "trustees"> | Pick<ElectionJson, "keygen"> =
    raw.keygen !== undefined ? { keygen: normalizeKeygen(raw.keygen, bad) } : { trustees: normalizeTrustees(raw.trustees, bad) };
  // 전원 방식의 모양과 항목 순서는 문턱 방식이 생기기 전과 같다 (예전에 등록한 선거가 그대로 읽히게).
  const election: ElectionJson = {
    id,
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    allowRevote: raw.allowRevote,
    contests,
    issuerKey: { n: ik.n, e: ik.e },
    ...keys,
  };
  try {
    electionKey(election); // 위원 키 증명(문턱 방식은 키 생성 의식의 서명·증명 전부)을 확인한다
  } catch {
    throw bad(election.keygen ? "키 생성 의식의 기록" : "개표 위원 키 증명");
  }
  return election;
}

/**
 * 발급 공개키(RSA)가 쓸 만한 키인지. 선거를 새로 등록하거나 선거 정보를 바꿀 때만 본다 (이미 저장된 선거는 그대로 읽힌다).
 * e 가 1 이면 서명이 메시지 그대로라 비밀키 없이 누구나 투표권을 만들고, n 이 짧으면 인수분해된다. 그런 키로 만든 게시판도
 * 검증기는 받아들이므로 여기서 걸러 낸다. 조건: n 은 2048~8192비트의 홀수(앞자리 0 없는 소문자 16진), e 는 65537.
 */
export function requireSoundIssuerKey(e: Pick<ElectionJson, "issuerKey">): void {
  const { n, e: exponent } = e.issuerKey;
  const bad = (what: string) => new ApiError(400, "BAD_ELECTION", `선거 정보가 올바르지 않습니다: 발급 공개키 (${what})`);
  if (!/^[1-9a-f][0-9a-f]*$/.test(n)) throw bad("n 은 앞자리 0 없는 소문자 16진");
  const bits = (n.length - 1) * 4 + parseInt(n[0], 16).toString(2).length;
  if (bits < 2048 || bits > 8192) throw bad("n 은 2048~8192비트");
  if (parseInt(n[n.length - 1], 16) % 2 === 0) throw bad("n 은 홀수");
  if (exponent !== "10001") throw bad("e 는 65537");
}

type Bad = (what: string) => ApiError;

function normalizeTrustees(raw: unknown, bad: Bad): NonNullable<ElectionJson["trustees"]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) throw bad("개표 위원 수");
  return raw.map((t: unknown) => {
    if (!isObj(t) || !isObj(t.pok) || !HEX64.test(String(t.h)) || !HEX64.test(String(t.pok.c)) || !HEX64.test(String(t.pok.z))) throw bad("개표 위원 키");
    return { h: t.h as string, pok: { c: t.pok.c as string, z: t.pok.z as string } };
  });
}

/**
 * 끝난 키 생성 의식의 기록(PROTOCOL.md 9.3절)을 정해진 항목과 순서로 다시 만든다. 서명과 증명은 electionKey 가 확인한다.
 * 받은 글자를 그대로 두지 않고 읽은 값을 다시 적으므로 정수는 언제나 소수점 없는 십진수로 나간다 (9.1절).
 * 끝나지 않은 기록(빈 자리)과 불만이 붙은 기록은 받지 않는다. 위원 한 명이 혼자 열 수 있는 t = 1 도 받지 않는다 (10.1절).
 */
function normalizeKeygen(raw: unknown, bad: Bad): KeygenJson {
  const proof = (p: unknown) => {
    if (!isObj(p) || !HEX64.test(String(p.c)) || !HEX64.test(String(p.z))) throw bad("키 생성 기록의 증명");
    return { c: p.c as string, z: p.z as string };
  };
  if (!isObj(raw) || raw.mode !== "threshold") throw bad("키 방식");
  const { t, n, ceremony } = raw;
  if (typeof t !== "number" || typeof n !== "number" || !Number.isInteger(t) || !Number.isInteger(n) || t < 2 || t > n || n > 32) throw bad("문턱 설정 (2 ≤ t ≤ n ≤ 32)");
  if (typeof ceremony !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(ceremony)) throw bad("키 생성 의식의 이름");
  if (raw.complaints !== undefined) throw bad("불만이 제기된 키 생성 의식은 쓸 수 없습니다");
  const slots = (v: unknown): unknown[] => {
    if (!Array.isArray(v) || v.length !== n) throw bad("키 생성 기록의 자리 수");
    return v;
  };
  return {
    mode: "threshold", t, n, ceremony,
    keys: slots(raw.keys).map((k) => {
      if (!isObj(k) || !HEX64.test(String(k.e))) throw bad("통신 키 기록");
      return { e: k.e as string, sig: proof(k.sig) };
    }),
    deals: slots(raw.deals).map((d, i) => {
      if (!isObj(d) || !Array.isArray(d.commitments) || d.commitments.length !== t || !d.commitments.every((c) => HEX64.test(String(c)))) throw bad("분배 기록의 커밋");
      if (!Array.isArray(d.shares) || d.shares.length !== n || !d.shares.every((x, j) => (j === i ? x === null : HEX128.test(String(x))))) throw bad("분배 기록의 몫");
      return { commitments: d.commitments as string[], pok: proof(d.pok), shares: d.shares as (string | null)[], sig: proof(d.sig) };
    }),
    confirms: slots(raw.confirms).map((c) => {
      if (!isObj(c)) throw bad("확인 기록");
      return { sig: proof(c.sig) };
    }),
  };
}

/** `shares[문항][칸]` 이 선거의 문항 수·칸 수와 맞는지 본다. 칸은 단일 선택이면 선택지, 순위 선택이면 순위 조합이다. */
export function parseShares(e: ElectionJson, raw: unknown): ShareJson[][] {
  const bad = () => badRequest("부분 복호화의 모양이 선거의 문항 수·칸 수와 맞지 않습니다.");
  if (!Array.isArray(raw) || raw.length !== e.contests.length) throw bad();
  return raw.map((row: unknown, k) => {
    if (!Array.isArray(row) || row.length !== contestShape(e.contests[k]).cells) throw bad();
    return row.map((s: unknown) => {
      if (!isObj(s) || !isObj(s.proof) || !HEX64.test(String(s.d)) || !HEX64.test(String(s.proof.c)) || !HEX64.test(String(s.proof.z))) throw bad();
      return { d: s.d as string, proof: { c: s.proof.c as string, z: s.proof.z as string } };
    });
  });
}
