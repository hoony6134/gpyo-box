import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verifyBoard } from "gpyo-crypto";
import { close, decrypt, http, issue, makeElection, register, signed, startServer, vote, type Server, type Sim } from "./helpers.js";

let s: Server;
before(async () => {
  s = await startServer();
});
after(() => s.app.close());

const internal = (sim: Sim) => `/internal/elections/${sim.election.id}`;
const held = (sim: Sim, over: Record<string, unknown> = {}) =>
  signed(s, "PUT", internal(sim), { election: sim.election, opensAt: sim.opensAt, closesAt: sim.closesAt, holdDecryptions: true, ...over });

describe("개표 기준 확인 전의 복호화 보류", () => {
  it("보류로 등록한 선거는 마감 뒤에도 풀어 주기 전까지 복호화를 받지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 2 });
    const reg = await held(sim);
    assert.equal(reg.status, 200);
    assert.deepEqual(reg.body.decryptions, { submitted: [], required: 2, held: true });
    assert.equal((await vote(s, sim, issue(sim), [0])).status, 201);

    // 투표 중에는 풀 수 없다
    assert.equal((await signed(s, "POST", `${internal(sim)}/release`)).body.code, "NOT_CLOSED");
    // 마감 시각만 바꾸는 재등록(조기 종료·연장)은 보류를 건드리지 않는다
    assert.equal((await close(s, sim)).body.decryptions.held, true);

    const refused = await decrypt(s, sim, 0);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "DECRYPTION_HELD");
    assert.equal((await http(s, "GET", `/v1/elections/${sim.election.id}`)).body.decryptions.held, true);

    // 서명 없이는 풀 수 없다
    assert.equal((await http(s, "POST", `${internal(sim)}/release`)).status, 401);
    assert.equal((await decrypt(s, sim, 0)).body.code, "DECRYPTION_HELD");

    const rel = await signed(s, "POST", `${internal(sim)}/release`);
    assert.equal(rel.status, 200);
    assert.deepEqual(rel.body.decryptions, { submitted: [], required: 2 });
    assert.equal((await signed(s, "POST", `${internal(sim)}/release`)).status, 200, "여러 번 불러도 된다");

    assert.equal((await decrypt(s, sim, 0)).status, 201);
    const last = await decrypt(s, sim, 1);
    assert.equal(last.body.status, "TALLIED");
    assert.deepEqual(verifyBoard((await http(s, "GET", `/v1/elections/${sim.election.id}/board`)).body), [[1, 0]]);
  });

  it("보류 중에 연장하면 다시 표를 받고, 끝내 못 미치면 미개표로 종결한다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 2 });
    await held(sim);
    const first = issue(sim);
    assert.equal((await vote(s, sim, first, [1])).status, 201);
    await close(s, sim);
    assert.equal((await vote(s, sim, issue(sim), [0])).body.code, "ELECTION_NOT_OPEN");

    // 연장: gpyo-api 가 마감 시각을 뒤로 옮겨 다시 등록한다
    const later = new Date(Date.now() + 3600_000).toISOString();
    const ext = await register(s, sim, { closesAt: later });
    assert.equal(ext.status, 200);
    assert.deepEqual({ status: ext.body.status, closesAt: ext.body.closesAt, held: ext.body.decryptions.held }, { status: "OPEN", closesAt: later, held: true });
    assert.equal((await vote(s, sim, issue(sim), [0])).status, 201);
    assert.equal((await http(s, "GET", `/v1/elections/${sim.election.id}`)).body.head.count, 2);

    await close(s, sim);
    const sealed = await signed(s, "POST", `${internal(sim)}/seal`);
    assert.equal(sealed.body.status, "SEALED");
    // 종결한 선거는 풀어 줄 수 없고 복호화도 받지 않는다
    assert.equal((await signed(s, "POST", `${internal(sim)}/release`)).body.code, "SEALED");
    assert.equal((await decrypt(s, sim, 0)).body.code, "SEALED");
  });

  it("보류는 처음 등록할 때만 정한다: 나중에 걸거나, 다시 등록해서 풀 수 없다", async () => {
    const plain = await makeElection({ contests: [2], revote: false, trustees: 1 });
    await register(s, plain);
    assert.equal((await held(plain)).body.decryptions.held, undefined);
    await close(s, plain);
    assert.equal((await decrypt(s, plain, 0)).status, 201, "보류 없이 등록한 선거는 예전처럼 받는다");

    const sim = await makeElection({ contests: [2], revote: false, trustees: 1 });
    await held(sim);
    assert.equal((await held(sim, { holdDecryptions: false })).body.decryptions.held, true);
    assert.equal((await register(s, sim)).body.decryptions.held, true);
    assert.equal((await signed(s, "POST", `/internal/elections/nope-${sim.election.id}/release`)).status, 404);
  });
});
