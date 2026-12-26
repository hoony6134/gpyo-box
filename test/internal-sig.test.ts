// 내부 호출 서명(v2): 받는 투표함·보낸 시각·선거별 순번이 서명 대상에 들어가, 가로챈 요청을 다시 보낼 수 없다.
import { ed25519 } from "@noble/curves/ed25519.js";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { signedMessageV2 } from "../src/internal.guard.js";
import { apiKey, BOX_ID, http, issue, makeElection, nextSeq, register, signed, signedV1, startServer, vote, type Server, type Sim } from "./helpers.js";

let s: Server;
before(async () => { s = await startServer(); });
after(async () => { await s.app.close(); });

const internal = (sim: Sim, rest = "") => `/internal/elections/${sim.election.id}${rest}`;
const bodyOf = (sim: Sim, over: Record<string, unknown> = {}) => ({ election: sim.election, opensAt: sim.opensAt, closesAt: sim.closesAt, ...over });
const statusOf = async (sim: Sim) => (await http(s, "GET", `/v1/elections/${sim.election.id}`)).body.status;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("내부 호출 서명 v2", () => {
  it("서명 대상의 바이트 배치는 정해진 시험 벡터와 같다", () => {
    // gpyo-api 의 보내는 쪽과 맞춰 보는 값. 비밀키는 시험에만 쓰는 공개된 값이다 (0x01 서른두 번).
    const seed = new Uint8Array(32).fill(1), aud = "https://box.gpyo.test", ts = "1798761600000";
    assert.equal(hex(ed25519.getPublicKey(seed)), "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c");
    const m1 = signedMessageV2(aud, "post", "/internal/elections/abc/seal", ts, "7");
    assert.equal(Buffer.from(m1).toString("utf8"), "gpyo-internal/v2\nhttps://box.gpyo.test\nPOST /internal/elections/abc/seal\n1798761600000\n7\n");
    assert.equal(m1.length, 89);
    assert.equal(hex(ed25519.sign(m1, seed)), "58b176389e74f17e68bcdde2a18724c049515329f1925ca4f592b162ae3ddb9fbec6a0b0f3fec3e0431bf2126e0545ff0521be03523a92bfb37e817c45ccda04");
    const m2 = signedMessageV2(aud, "PUT", "/internal/elections/abc", ts, "8", Buffer.from('{"a":1}', "utf8"));
    assert.equal(hex(ed25519.sign(m2, seed)), "cda90029403dbf068bf03017470c1211f545dfa0e0ec0da6b01acc38283817139e14395b175223087032e88845a2d63749b1303fe53a06e4979895d3758b6709");
  });

  it("받아들인 순번을 응답 헤더로 알려 준다", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    const seq = nextSeq();
    const r = await signed(s, "PUT", internal(sim), bodyOf(sim), undefined, { seq });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-gpyo-seq"), seq);
  });

  it("가로챈 요청을 다시 보내면 409 STALE_SEQUENCE 이고 일정은 바뀌지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    // 공격자가 가로채 둔 요청: 마감이 한 시간 뒤인 등록
    const captured = { timestamp: String(Date.now()), seq: nextSeq() };
    assert.equal((await signed(s, "PUT", internal(sim), bodyOf(sim), undefined, captured)).status, 200);
    // 관리자가 조기 종료한다
    const closeSeq = nextSeq();
    const closed = await signed(s, "PUT", internal(sim), bodyOf(sim, { closesAt: new Date(Date.now() - 1000).toISOString() }), undefined, { seq: closeSeq });
    assert.equal(closed.body.status, "CLOSED");
    // 가로챈 요청을 글자 그대로 다시 보낸다 (Ed25519 서명은 결정적이라 같은 바이트가 된다)
    const replay = await signed(s, "PUT", internal(sim), bodyOf(sim), undefined, captured);
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, "STALE_SEQUENCE");
    assert.equal(replay.headers.get("x-gpyo-seq"), closeSeq, "마지막으로 받은 순번을 알려 준다");
    assert.equal(await statusOf(sim), "CLOSED", "다시 열리지 않는다");
    // 새로 서명했더라도 순번이 같거나 작으면 받지 않는다
    assert.equal((await signed(s, "PUT", internal(sim), bodyOf(sim), undefined, { seq: closeSeq })).body.code, "STALE_SEQUENCE");
    assert.equal((await signed(s, "POST", internal(sim, "/seal"), undefined, undefined, { seq: "1" })).body.code, "STALE_SEQUENCE");
    assert.equal(await statusOf(sim), "CLOSED");
    // 더 큰 순번의 요청은 받는다
    assert.equal((await signed(s, "PUT", internal(sim), bodyOf(sim))).body.status, "OPEN");
  });

  it("순번은 맞지만 다른 규칙으로 거절된 요청도 순번을 쓴 것으로 친다", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    await register(s, sim);
    assert.equal((await vote(s, sim, issue(sim), [0])).status, 201);
    // 표가 들어온 뒤의 시작 시각 변경은 거절된다
    const rejected = { timestamp: String(Date.now()), seq: nextSeq() };
    const moved = bodyOf(sim, { opensAt: new Date(Date.now() - 7200_000).toISOString() });
    assert.equal((await signed(s, "PUT", internal(sim), moved, undefined, rejected)).body.code, "ELECTION_LOCKED");
    // 같은 요청을 다시 보내면 규칙을 다시 따져 보지도 않는다
    const again = await signed(s, "PUT", internal(sim), moved, undefined, rejected);
    assert.equal(again.body.code, "STALE_SEQUENCE");
    assert.equal(again.headers.get("x-gpyo-seq"), rejected.seq);
  });

  it("보낸 시각이 허용 범위를 벗어나면 401 REQUEST_EXPIRED", async (t) => {
    const sim = await makeElection({ contests: [2], revote: false });
    const at = (ms: number) => signed(s, "PUT", internal(sim), bodyOf(sim), undefined, { timestamp: String(Date.now() + ms) });
    for (const ms of [-301_000, 301_000]) {
      const r = await at(ms);
      assert.equal(r.status, 401);
      assert.equal(r.body.code, "REQUEST_EXPIRED");
    }
    assert.equal(await statusOf(sim), undefined, "등록되지 않았다");
    assert.equal((await at(-240_000)).status, 200, "허용 범위 안");
    process.env.INTERNAL_MAX_SKEW_MS = "1000";
    t.after(() => { delete process.env.INTERNAL_MAX_SKEW_MS; });
    assert.equal((await at(-5_000)).body.code, "REQUEST_EXPIRED", "허용 범위를 좁힐 수 있다");
    assert.equal((await at(0)).status, 200);
  });

  it("다른 투표함에 보낸 요청, 형식이 틀린 헤더, 쿼리 문자열은 받지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    const p = internal(sim), body = bodyOf(sim);
    assert.equal((await signed(s, "PUT", p, body, undefined, { audience: "https://other-box.gpyo.test" })).status, 401, "받는 투표함이 다르다");
    for (const seq of ["0", "01", "1e3", "-1", "9007199254740993", "12345678901234567"]) {
      assert.equal((await signed(s, "PUT", p, body, undefined, { seq })).status, 401, `순번 ${seq}`);
    }
    for (const timestamp of ["0", String(Math.floor(Date.now() / 1000)), `${Date.now()}.5`, ` ${Date.now()}`]) {
      assert.equal((await signed(s, "PUT", p, body, undefined, { timestamp })).status, 401, `시각 ${timestamp}`);
    }
    // 시각과 순번은 함께 있어야 한다
    const raw = JSON.stringify(body), timestamp = String(Date.now()), seq = nextSeq();
    const sig = hex(ed25519.sign(signedMessageV2(BOX_ID, "PUT", p, timestamp, seq, Buffer.from(raw, "utf8")), apiKey.secretKey));
    assert.equal((await http(s, "PUT", p, raw, { "x-gpyo-signature": sig, "x-gpyo-timestamp": timestamp })).status, 401);
    assert.equal((await http(s, "PUT", p, raw, { "x-gpyo-signature": sig, "x-gpyo-seq": seq })).status, 401);
    // 쿼리 문자열은 서명 대상에 들어가지 않으므로 아예 받지 않는다
    const q = await http(s, "PUT", `${p}?x=1`, raw, { "x-gpyo-signature": sig, "x-gpyo-timestamp": timestamp, "x-gpyo-seq": seq });
    assert.equal(q.status, 400);
    assert.equal(await statusOf(sim), undefined, "아무것도 등록되지 않았다");
    assert.equal((await http(s, "PUT", p, raw, { "x-gpyo-signature": sig, "x-gpyo-timestamp": timestamp, "x-gpyo-seq": seq })).status, 200, "같은 서명을 제대로 보내면 받는다");
  });

  it("BOX_ID 가 없으면 503", async (t) => {
    const sim = await makeElection({ contests: [2], revote: false });
    delete process.env.BOX_ID;
    t.after(() => { process.env.BOX_ID = BOX_ID; });
    const r = await signed(s, "PUT", internal(sim), bodyOf(sim));
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "NOT_CONFIGURED");
    process.env.BOX_ID = "띄어 쓴 이름";
    assert.equal((await signed(s, "PUT", internal(sim), bodyOf(sim), undefined, { audience: "띄어 쓴 이름" })).status, 503, "형식이 틀린 식별자");
  });

  it("예전 형식(v1)은 기본으로 받지 않고, INTERNAL_SIG_LEGACY=1 이어도 새 형식을 받은 선거에는 받지 않는다", async (t) => {
    const sim = await makeElection({ contests: [2], revote: false });
    const off = await signedV1(s, "PUT", internal(sim), bodyOf(sim));
    assert.equal(off.status, 401);
    assert.equal(off.body.code, "BAD_SIGNATURE");

    process.env.INTERNAL_SIG_LEGACY = "1";
    t.after(() => { delete process.env.INTERNAL_SIG_LEGACY; });
    const v1 = await signedV1(s, "PUT", internal(sim), bodyOf(sim));
    assert.equal(v1.status, 200, "옮겨 가는 동안에는 받는다");
    assert.equal(v1.headers.get("x-gpyo-seq"), null);
    const later = bodyOf(sim, { closesAt: new Date(Date.now() + 7200_000).toISOString() });
    assert.equal((await signedV1(s, "PUT", internal(sim), later)).status, 200);
    // 새 형식의 요청을 한 번 받으면 그 선거는 예전 형식으로 돌아가지 않는다
    assert.equal((await signed(s, "PUT", internal(sim), later)).status, 200);
    const back = await signedV1(s, "PUT", internal(sim), bodyOf(sim));
    assert.equal(back.status, 401);
    assert.equal(back.body.code, "BAD_SIGNATURE");
    assert.equal((await signedV1(s, "POST", internal(sim, "/seal"))).status, 401);
    assert.equal(await statusOf(sim), "OPEN");
  });
});
