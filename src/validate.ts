import { electionKey, type ElectionJson, type ShareJson } from "gpyo-crypto";
import { ApiError, badRequest } from "./errors.js";

const HEX = /^[0-9a-f]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
// 선거 id 는 암호 문맥 문자열에 `|` 로 구분되어 들어가므로 글자를 제한한다.
const ID = /^[A-Za-z0-9._-]{1,128}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

export const isElectionId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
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
  const contests = raw.contests.map((c: unknown) => {
    if (!isObj(c) || (c.title !== undefined && !str(c.title, 500))) throw bad("문항");
    if (!Array.isArray(c.options) || c.options.length < 1 || c.options.length > 128 || !c.options.every((o) => str(o, 500))) throw bad("선택지");
    return { ...(c.title !== undefined ? { title: c.title as string } : {}), options: c.options as string[] };
  });
  const ik = raw.issuerKey;
  if (!isObj(ik) || typeof ik.n !== "string" || typeof ik.e !== "string" || !HEX.test(ik.n) || !HEX.test(ik.e) || ik.n.length > 2048 || ik.e.length > 16) throw bad("발급 공개키");
  if (!Array.isArray(raw.trustees) || raw.trustees.length < 1 || raw.trustees.length > 32) throw bad("개표 위원 수");
  const trustees = raw.trustees.map((t: unknown) => {
    if (!isObj(t) || !isObj(t.pok) || !HEX64.test(String(t.h)) || !HEX64.test(String(t.pok.c)) || !HEX64.test(String(t.pok.z))) throw bad("개표 위원 키");
    return { h: t.h as string, pok: { c: t.pok.c as string, z: t.pok.z as string } };
  });
  const election: ElectionJson = {
    id,
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    allowRevote: raw.allowRevote,
    contests,
    issuerKey: { n: ik.n, e: ik.e },
    trustees,
  };
  try {
    electionKey(election); // 위원 키 증명을 모두 확인한다
  } catch {
    throw bad("개표 위원 키 증명");
  }
  return election;
}

/** `shares[문항][선택지]` 가 선거의 문항·선택지 수와 맞는지 본다. */
export function parseShares(e: ElectionJson, raw: unknown): ShareJson[][] {
  const bad = () => badRequest("부분 복호화의 모양이 선거의 문항·선택지 수와 맞지 않습니다.");
  if (!Array.isArray(raw) || raw.length !== e.contests.length) throw bad();
  return raw.map((row: unknown, k) => {
    if (!Array.isArray(row) || row.length !== e.contests[k].options.length) throw bad();
    return row.map((s: unknown) => {
      if (!isObj(s) || !isObj(s.proof) || !HEX64.test(String(s.d)) || !HEX64.test(String(s.proof.c)) || !HEX64.test(String(s.proof.z))) throw bad();
      return { d: s.d as string, proof: { c: s.proof.c as string, z: s.proof.z as string } };
    });
  });
}
