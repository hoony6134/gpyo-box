// 시험 도우미: gpyo-api(선거 등록·투표권 발급), 유권자의 브라우저, 개표 위원의 역할을 gpyo-crypto 로 흉내 낸다.
import { ed25519 } from "@noble/curves/ed25519.js";
import type { NestExpressApplication } from "@nestjs/platform-express";
import {
  boardHead, castVote, dkgAccept, dkgNew, dkgNewSecret, dkgStep, issuerKey, newToken, token as tk, tokenMessage, trusteeDecrypt, trusteeKeygen,
  type BoardJson, type Choice, type ContestJson, type ElectionJson, type KeygenJson,
} from "gpyo-crypto";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { signedMessage, signedMessageV2 } from "../src/internal.guard.js";

export const WEB_ORIGIN = "https://web.gpyo.test";
/** 이 투표함의 식별자. 내부 호출의 서명 대상에 들어간다. */
export const BOX_ID = "https://box.gpyo.test";
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export const apiKey = ed25519.keygen();
export const otherKey = ed25519.keygen();

export type Server = { app: NestExpressApplication; url: string };

export async function startServer(): Promise<Server> {
  process.env.API_VERIFY_KEY = hex(apiKey.publicKey);
  process.env.WEB_ORIGIN = WEB_ORIGIN;
  process.env.BOX_ID = BOX_ID;
  const app = await createApp();
  await app.listen(0, "127.0.0.1");
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}` };
}

export type Res<T = any> = { status: number; body: T; headers: Headers }; // eslint-disable-line @typescript-eslint/no-explicit-any

export async function http(s: Server, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const r = await fetch(s.url + path, { method, body: raw, headers: { ...(raw !== undefined ? { "content-type": "application/json" } : {}), ...headers } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
}

let lastSeq = 0;
/** gpyo-api 가 하듯 지금 시각을 바탕으로, 앞서 쓴 값보다 큰 순번을 낸다. */
export const nextSeq = (): string => String((lastSeq = Math.max(Date.now(), lastSeq + 1)));

/** gpyo-api 가 하는 것처럼 받는 투표함·메서드·경로·보낸 시각·순번·본문에 서명해 보낸다. `over` 로 시각·순번·받는 투표함을 바꿔 볼 수 있다. */
export function signed(
  s: Server, method: string, path: string, body?: unknown, key: Uint8Array = apiKey.secretKey,
  over: { timestamp?: string; seq?: string; audience?: string } = {},
): Promise<Res> {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const timestamp = over.timestamp ?? String(Date.now()), seq = over.seq ?? nextSeq();
  const sig = hex(ed25519.sign(signedMessageV2(over.audience ?? BOX_ID, method, path, timestamp, seq, Buffer.from(raw, "utf8")), key));
  return http(s, method, path, body === undefined ? undefined : raw, { "x-gpyo-signature": sig, "x-gpyo-timestamp": timestamp, "x-gpyo-seq": seq });
}

/** 예전 형식(v1): `<메서드> <경로>\n<본문>` 에만 서명한다. 시각도 순번도 없다. */
export function signedV1(s: Server, method: string, path: string, body?: unknown, key: Uint8Array = apiKey.secretKey): Promise<Res> {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const sig = hex(ed25519.sign(signedMessage(method, path, Buffer.from(raw, "utf8")), key));
  return http(s, method, path, body === undefined ? undefined : raw, { "x-gpyo-signature": sig });
}

export type Sim = {
  election: ElectionJson;
  sk: tk.IssuerSecret;
  xs: string[];
  opensAt: string;
  closesAt: string;
};

let seq = 0;
/** 문항: 숫자면 선택지가 그만큼인 단일 선택, 객체면 선택지 수 `n` 과 그 밖의 문항 설정(순위 선택 등) */
export type ContestSpec = number | ({ n: number } & Omit<ContestJson, "options" | "title">);

/**
 * 위원 n 명이 키 생성 의식(PROTOCOL.md 9절)을 끝까지 치른다. 위원의 기기가 하듯 dkgStep 이 시키는 기록만 올리고,
 * 투표함이 하듯 dkgAccept 로만 받는다. `until` 을 주면 그 단계에서 멈춘 기록을 돌려준다.
 */
export function runCeremony(id: string, t: number, n: number, o: { name?: string; secrets?: string[]; until?: "keys" | "deals" | "confirms" } = {}): { keygen: KeygenJson; secrets: string[] } {
  const secrets = o.secrets ?? Array.from({ length: n }, () => dkgNewSecret());
  let kg = dkgNew(t, n, o.name ?? "1");
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < n; i++) {
      const step = dkgStep(id, kg, i, secrets[i]);
      if (step.action === "key" || step.action === "deal" || step.action === "confirm") {
        if (o.until === (step.action === "key" ? "keys" : step.action === "deal" ? "deals" : "confirms") && i === n - 1) return { keygen: kg, secrets };
        kg = dkgAccept(id, kg, { kind: step.action, trustee: i, record: step.record } as Parameters<typeof dkgAccept>[2]);
      }
    }
  }
  return { keygen: kg, secrets };
}

/** threshold 를 주면 문턱 방식(n 명 가운데 t 명)의 선거다: `trustees` 대신 끝난 키 생성 의식의 기록 `keygen` 이 들어가고, `xs` 는 위원의 비밀이다. */
export async function makeElection(o: { contests: ContestSpec[]; revote: boolean; trustees?: number; threshold?: { t: number; n: number } }): Promise<Sim> {
  const id = `t${Date.now().toString(36)}-${seq++}-${hex(crypto.getRandomValues(new Uint8Array(4)))}`;
  const sk = await tk.generateIssuerKey(2048);
  const dkg = o.threshold ? runCeremony(id, o.threshold.t, o.threshold.n) : null;
  const keys = dkg ? [] : Array.from({ length: o.trustees ?? 3 }, (_, i) => trusteeKeygen(id, i));
  const election: ElectionJson = {
    id, title: "시험 선거", allowRevote: o.revote,
    contests: o.contests.map((c, k) => {
      const { n, ...rest } = typeof c === "number" ? { n: c } : c;
      return { title: `문항 ${k + 1}`, options: Array.from({ length: n }, (_, i) => `선택지 ${i + 1}`), ...rest };
    }),
    issuerKey: { n: sk.n.toString(16), e: sk.e.toString(16) },
    ...(dkg ? { keygen: dkg.keygen } : { trustees: keys.map((k) => k.pub) }),
  };
  return { election, sk, xs: dkg ? dkg.secrets : keys.map((k) => k.x), opensAt: new Date(Date.now() - 3600_000).toISOString(), closesAt: new Date(Date.now() + 3600_000).toISOString() };
}

export const register = (s: Server, sim: Sim, over: Partial<{ election: ElectionJson; opensAt: string; closesAt: string }> = {}) =>
  signed(s, "PUT", `/internal/elections/${sim.election.id}`, { election: sim.election, opensAt: sim.opensAt, closesAt: sim.closesAt, ...over });

/** 마감 시각을 과거로 옮겨 투표를 끝낸다 (gpyo-api 의 조기 종료와 같은 호출). */
export const close = (s: Server, sim: Sim) => register(s, sim, { closesAt: new Date(Date.now() - 1000).toISOString() });

/** 은닉 서명으로 투표권을 발급받는다 (유권자 ↔ 발급 서비스). */
export function issue(sim: Sim): { token: string; signature: string } {
  const pk = issuerKey(sim.election), token = newToken(), msg = tokenMessage(sim.election.id, token);
  const { blinded, inv } = tk.blind(pk, msg);
  return { token, signature: hex(tk.finalize(pk, msg, tk.blindSign(sim.sk, blinded), inv)) };
}

export function vote(s: Server, sim: Sim, t: { token: string; signature: string }, choices: Choice[]) {
  const v = castVote(sim.election, t.token, choices);
  return http(s, "POST", `/v1/elections/${sim.election.id}/ballots`, { token: t.token, signature: t.signature, ballot: v.ballot }).then((r) => ({ ...r, receipt: v.receipt }));
}

export const getBoard = async (s: Server, sim: Sim): Promise<BoardJson> => (await http(s, "GET", `/v1/elections/${sim.election.id}/board`)).body;

/** 게시판을 쪽으로 나눠 받아 이어 붙인다 (`?from=`). 받은 쪽 수도 함께 돌려준다. */
export async function getBoardPaged(s: Server, sim: Sim): Promise<{ board: BoardJson; pages: number }> {
  let from: number | null = 0, pages = 0, board: BoardJson | null = null;
  while (from !== null) {
    const r: Res = await http(s, "GET", `/v1/elections/${sim.election.id}/board?from=${from}`);
    if (r.status !== 200) throw new Error(`board page ${from}: ${r.status}`);
    const { page, ...rest } = r.body;
    board = board ? { ...rest, entries: [...board.entries, ...rest.entries] } : rest;
    from = page.next; pages++;
  }
  return { board: board!, pages };
}

/**
 * 개표 위원이 자기 기기에서 게시판을 받아 부분 복호화한 뒤 제출한다.
 * 위원은 키 방식과 상관없이 공고된 마감 상태(기록 수와 마지막 체인 해시)와 받은 게시판을 견준 뒤에만 복호화한다 (PROTOCOL.md 10.2절).
 */
export async function decrypt(s: Server, sim: Sim, trustee: number, board?: BoardJson) {
  const doc = board ?? (await getBoard(s, sim));
  // 마감 전에는 공고된 값이 없다. 그때는 받은 게시판의 머리를 그대로 써서 서버가 거부하는지만 본다.
  const agg = await http(s, "GET", `/v1/elections/${sim.election.id}/aggregate`);
  const announced = agg.status === 200 ? { entries: agg.body.count, head: agg.body.chainHash } : boardHead(doc);
  const shares = trusteeDecrypt(doc, trustee, sim.xs[trustee], announced);
  return http(s, "POST", `/v1/elections/${sim.election.id}/decryptions`, { trustee, shares });
}

export const pick = (n: number) => Number(crypto.getRandomValues(new Uint32Array(1))[0] % n);

/** 재투표를 켠 채로 시험한다. 투표함은 기본으로 재투표를 받지 않는다 (GPYO_BOX_UNSAFE_ALLOW_REVOTE). 시험이 끝나면 되돌린다. */
export function allowRevote(t: { after: (f: () => void) => void }): void {
  process.env.GPYO_BOX_UNSAFE_ALLOW_REVOTE = "1";
  t.after(() => { delete process.env.GPYO_BOX_UNSAFE_ALLOW_REVOTE; });
}
