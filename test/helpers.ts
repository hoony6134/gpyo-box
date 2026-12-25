// 시험 도우미: gpyo-api(선거 등록·투표권 발급), 유권자의 브라우저, 개표 위원의 역할을 gpyo-crypto 로 흉내 낸다.
import { ed25519 } from "@noble/curves/ed25519.js";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { castVote, issuerKey, newToken, token as tk, tokenMessage, trusteeDecrypt, trusteeKeygen, type BoardJson, type Choice, type ContestJson, type ElectionJson } from "gpyo-crypto";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { signedMessage } from "../src/internal.guard.js";

export const WEB_ORIGIN = "https://web.gpyo.test";
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export const apiKey = ed25519.keygen();
export const otherKey = ed25519.keygen();

export type Server = { app: NestExpressApplication; url: string };

export async function startServer(): Promise<Server> {
  process.env.API_VERIFY_KEY = hex(apiKey.publicKey);
  process.env.WEB_ORIGIN = WEB_ORIGIN;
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

/** gpyo-api 가 하는 것처럼 `<메서드> <경로>\n<본문>` 에 서명해 보낸다. */
export function signed(s: Server, method: string, path: string, body?: unknown, key: Uint8Array = apiKey.secretKey): Promise<Res> {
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

export async function makeElection(o: { contests: ContestSpec[]; revote: boolean; trustees?: number }): Promise<Sim> {
  const id = `t${Date.now().toString(36)}-${seq++}-${hex(crypto.getRandomValues(new Uint8Array(4)))}`;
  const sk = await tk.generateIssuerKey(2048);
  const keys = Array.from({ length: o.trustees ?? 3 }, (_, i) => trusteeKeygen(id, i));
  const election: ElectionJson = {
    id, title: "시험 선거", allowRevote: o.revote,
    contests: o.contests.map((c, k) => {
      const { n, ...rest } = typeof c === "number" ? { n: c } : c;
      return { title: `문항 ${k + 1}`, options: Array.from({ length: n }, (_, i) => `선택지 ${i + 1}`), ...rest };
    }),
    issuerKey: { n: sk.n.toString(16), e: sk.e.toString(16) },
    trustees: keys.map((k) => k.pub),
  };
  return { election, sk, xs: keys.map((k) => k.x), opensAt: new Date(Date.now() - 3600_000).toISOString(), closesAt: new Date(Date.now() + 3600_000).toISOString() };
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

/** 개표 위원이 자기 기기에서 게시판을 받아 부분 복호화한 뒤 제출한다. */
export async function decrypt(s: Server, sim: Sim, trustee: number, board?: BoardJson) {
  const shares = trusteeDecrypt(board ?? (await getBoard(s, sim)), trustee, sim.xs[trustee]);
  return http(s, "POST", `/v1/elections/${sim.election.id}/decryptions`, { trustee, shares });
}

export const pick = (n: number) => Number(crypto.getRandomValues(new Uint32Array(1))[0] % n);
