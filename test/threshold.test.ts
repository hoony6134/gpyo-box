// 문턱 방식(t-of-n)의 선거: 끝난 키 생성 의식의 기록으로 등록하고, 아무 t 명의 조각으로 개표한다.
// 전원 방식의 선거가 예전과 똑같이 읽히고 검증되는지도 여기서 본다 (문턱 방식이 생기기 전에 만든 게시판 기록을 그대로 넣어 본다).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import prismaPkg from "@prisma/client";
import { genesis, genesisOf, trusteeDecrypt, verifyBoard, type BoardJson, type ElectionJson } from "gpyo-crypto";
import { allowRevote, close, decrypt, getBoard, getBoardPaged, http, issue, makeElection, register, runCeremony, signed, startServer, vote, type Server, type Sim } from "./helpers.js";

const VERIFY_PY = process.env.GPYO_VERIFY ?? join(process.cwd(), "..", "gpyo-verify", "verify.py");
const outDir = mkdtempSync(join(tmpdir(), "gpyo-box-th-"));
function verifyWithPython(t: { skip: (m: string) => void }, board: BoardJson) {
  if (!existsSync(VERIFY_PY)) return t.skip(`gpyo-verify 가 없습니다: ${VERIFY_PY}`);
  const file = join(outDir, `${board.election.id}.json`);
  writeFileSync(file, JSON.stringify(board));
  assert.match(execFileSync("python3", ["-I", VERIFY_PY, file], { encoding: "utf8" }), /검증 성공/);
}

let s: Server;
const db = new prismaPkg.PrismaClient();
before(async () => { s = await startServer(); });
after(async () => { await s.app.close(); await db.$disconnect(); });

const path = (sim: Sim, rest = "") => `/v1/elections/${sim.election.id}${rest}`;
const shape = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(shape) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, shape(x)])) : v;

describe("문턱 방식의 선거 등록", () => {
  it("끝난 키 생성 의식의 기록으로 등록하고, 체인은 그 기록에 묶인 시작값에서 시작한다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 2, n: 3 } });
    const reg = await register(s, sim);
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.deepEqual(reg.body.decryptions, { submitted: [], required: 2, trustees: 3 });
    assert.equal(reg.body.head.chainHash, genesisOf(sim.election));
    assert.notEqual(reg.body.head.chainHash, genesis(sim.election.id), "전원 방식의 시작값과 다르다");
    assert.deepEqual(reg.body.election, sim.election);
    assert.equal(reg.body.election.trustees, undefined);
  });

  it("DB(jsonb)를 거치며 항목 순서가 바뀐 기록도 같은 선거로 읽는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 2, n: 3 } });
    await register(s, sim);
    const row = await db.boxElection.findUniqueOrThrow({ where: { id: sim.election.id } });
    const stored = row.election as unknown as ElectionJson;
    // jsonb 는 항목을 길이·사전순으로 다시 놓는다: 저장된 글자는 보낸 글자와 다르다
    assert.notEqual(JSON.stringify(stored.keygen), JSON.stringify(sim.election.keygen));
    assert.deepEqual(shape(stored), shape(sim.election));
    // 그래도 같은 등록을 다시 보내면 바뀐 것이 없다고 답하고, 설정 버전이 그대로다
    const again = await register(s, sim);
    assert.equal(again.status, 200);
    assert.equal((await db.boxElection.findUniqueOrThrow({ where: { id: sim.election.id } })).configVersion, 1);
    // 내보내는 기록은 보낸 것과 글자까지 같다 (읽은 값을 정해진 순서로 다시 적는다)
    assert.equal(JSON.stringify((await getBoard(s, sim)).election), JSON.stringify(sim.election));
    assert.equal((await vote(s, sim, issue(sim), [1])).status, 201, "저장된 기록에서 계산한 키로 표를 받는다");
  });

  it("끝나지 않았거나 불만이 붙었거나 t 가 1 인 기록, trustees 와 함께 온 기록은 받지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 2, n: 3 } });
    const kg = sim.election.keygen!;
    const refuse = async (election: unknown, why: string) => {
      const r = await register(s, sim, { election: election as ElectionJson });
      assert.equal(r.status, 400, why);
      assert.equal(r.body.code, "BAD_ELECTION", why);
    };
    await refuse({ ...sim.election, keygen: runCeremony(sim.election.id, 2, 3, { until: "confirms" }).keygen }, "확인이 다 모이지 않은 기록");
    await refuse({ ...sim.election, keygen: { ...kg, confirms: [kg.confirms[0], kg.confirms[1], null] } }, "빈 자리");
    await refuse({ ...sim.election, keygen: { ...kg, complaints: [] } }, "불만 항목");
    await refuse({ ...sim.election, keygen: runCeremony(sim.election.id, 1, 3).keygen }, "t = 1");
    await refuse({ ...sim.election, keygen: runCeremony("another-election", 2, 3).keygen }, "다른 선거의 의식");
    await refuse({ ...sim.election, keygen: { ...kg, confirms: [kg.confirms[1], kg.confirms[0], kg.confirms[2]] } }, "자리가 바뀐 확인 서명");
    const other = await makeElection({ contests: [2], revote: false, trustees: 2 });
    await refuse({ ...sim.election, trustees: other.election.trustees }, "trustees 와 keygen 을 함께");
    await refuse({ ...sim.election, keygen: undefined }, "키가 없는 선거");
    assert.equal((await http(s, "GET", path(sim))).status, 404);
  });

  it("표가 들어오기 전에 키 기록을 바꾸면 체인의 시작값도 바뀐다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 2, n: 3 } });
    await register(s, sim);
    const next: ElectionJson = { ...sim.election, keygen: runCeremony(sim.election.id, 2, 3, { name: "2" }).keygen };
    const r = await register(s, sim, { election: next });
    assert.equal(r.status, 200);
    assert.equal(r.body.head.chainHash, genesisOf(next));
    assert.notEqual(genesisOf(next), genesisOf(sim.election));
  });
});

describe("문턱 방식의 개표 (3명 가운데 2명)", () => {
  it("t−1 명으로는 개표되지 않고, 다른 위원의 조각은 받지 않으며, t 명이 모이면 개표한다", async (t) => {
    allowRevote(t);
    const sim = await makeElection({ contests: [3, { n: 3, type: "ranked" }], revote: true, threshold: { t: 2, n: 3 } });
    await register(s, sim);
    const truth = [[0, 0, 0], Array(9).fill(0) as number[]];
    const a = issue(sim);
    assert.equal((await vote(s, sim, a, [0, [0]])).status, 201);
    assert.equal((await vote(s, sim, a, [2, [1, 0]])).status, 201, "재투표");
    truth[0][2]++; truth[1][5]++;
    for (const [c, r, cell] of [[1, [2], 2], [2, [0, 1], 3], [1, [1, 2], 6]] as const) {
      assert.equal((await vote(s, sim, issue(sim), [c, [...r]])).status, 201);
      truth[0][c]++; truth[1][cell]++;
    }
    assert.equal((await http(s, "POST", path(sim, "/decryptions"), { trustee: 0, shares: [] })).body.code, "NOT_CLOSED", "마감 전");
    await close(s, sim);
    const board = await getBoard(s, sim);
    const head = (await http(s, "GET", path(sim, "/aggregate"))).body;
    assert.deepEqual(head, { count: 5, chainHash: board.entries[4].chainHash });

    // 위원 2 가 낸다: 한 명으로는 아직 개표되지 않는다
    const first = await decrypt(s, sim, 2);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual(first.body, { status: "CLOSED", submitted: [2], required: 2, trustees: 3 });
    assert.equal((await getBoard(s, sim)).tally, null);
    assert.equal((await decrypt(s, sim, 2)).body.code, "ALREADY_SUBMITTED");

    // 위원 2 의 조각을 위원 0 의 것이라며 낸다, 위원 0 의 조각을 위원 1 의 것이라며 낸다: 검증 키가 달라 증명이 맞지 않는다
    const announced = { entries: head.count, head: head.chainHash };
    const of2 = trusteeDecrypt(board, 2, sim.xs[2], announced), of0 = trusteeDecrypt(board, 0, sim.xs[0], announced);
    for (const [trustee, shares] of [[0, of2], [1, of0]] as const) {
      const r = await http(s, "POST", path(sim, "/decryptions"), { trustee, shares });
      assert.equal(r.status, 400);
      assert.equal(r.body.code, "BAD_PROOF");
    }
    assert.equal((await http(s, "POST", path(sim, "/decryptions"), { trustee: 3, shares: of0 })).status, 400, "없는 위원 번호");
    assert.deepEqual((await http(s, "GET", path(sim))).body.decryptions, { submitted: [2], required: 2, trustees: 3 });

    // 위원 0 이 내면 t 명이 모였으므로 바로 개표한다. 위원 1 은 끝내 내지 않는다
    const second = await http(s, "POST", path(sim, "/decryptions"), { trustee: 0, shares: of0 });
    assert.deepEqual(second.body, { status: "TALLIED", submitted: [0, 2], required: 2, trustees: 3 });
    assert.equal((await decrypt(s, sim, 1)).body.code, "ALREADY_TALLIED");

    const done = await getBoard(s, sim);
    assert.deepEqual(done.tally!.trustees, [0, 2]);
    assert.deepEqual(done.tally!.counts, truth);
    assert.equal(done.tally!.decryptions[0][0].length, 2);
    assert.deepEqual(verifyBoard(done), truth);
    assert.deepEqual((await getBoardPaged(s, sim)).board, done, "쪽으로 나눠 받은 게시판도 같다");
    verifyWithPython(t, done);
  });

  it("개표 기준 보류가 걸린 선거는 풀어 주기 전까지 조각을 받지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 2, n: 3 } });
    const reg = await signed(s, "PUT", `/internal/elections/${sim.election.id}`, { election: sim.election, opensAt: sim.opensAt, closesAt: sim.closesAt, holdDecryptions: true });
    assert.deepEqual(reg.body.decryptions, { submitted: [], required: 2, trustees: 3, held: true });
    assert.equal((await vote(s, sim, issue(sim), [1])).status, 201);
    await close(s, sim);
    assert.equal((await decrypt(s, sim, 1)).body.code, "DECRYPTION_HELD");
    assert.equal((await signed(s, "POST", `/internal/elections/${sim.election.id}/release`)).status, 200);
    assert.equal((await decrypt(s, sim, 1)).status, 201);
    assert.equal((await decrypt(s, sim, 2)).body.status, "TALLIED");
    assert.deepEqual(verifyBoard(await getBoard(s, sim)), [[0, 1]]);
  });

  it("세 위원이 동시에 내도 결과는 하나이고, 실린 조각은 모두 검증된다", async (t) => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 2, n: 3 } });
    await register(s, sim);
    for (const c of [0, 1, 1]) assert.equal((await vote(s, sim, issue(sim), [c])).status, 201);
    await close(s, sim);
    const board = await getBoard(s, sim);
    const rs = await Promise.all([0, 1, 2].map((i) => decrypt(s, sim, i, board)));
    // 받은 조각은 둘 이상이고, 못 받은 요청은 이미 개표됐다는 답뿐이다
    assert.ok(rs.filter((r) => r.status === 201).length >= 2, JSON.stringify(rs.map((r) => r.body)));
    for (const r of rs) if (r.status !== 201) assert.equal(r.body.code, "ALREADY_TALLIED");
    const done = await getBoard(s, sim);
    assert.equal((await http(s, "GET", path(sim))).body.status, "TALLIED");
    const who = done.tally!.trustees!;
    assert.ok(who.length >= 2 && who.length <= 3);
    assert.deepEqual(who, rs.flatMap((r, i) => (r.status === 201 ? [i] : [])), "받은 조각은 모두 결과에 실린다");
    assert.deepEqual((await http(s, "GET", path(sim))).body.decryptions.submitted, who);
    assert.deepEqual(verifyBoard(done), [[1, 2]]);
    verifyWithPython(t, done);
  });

  it("미개표로 종결하면 모인 조각을 지우고 더 받지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, threshold: { t: 3, n: 3 } });
    await register(s, sim);
    assert.equal((await vote(s, sim, issue(sim), [0])).status, 201);
    await close(s, sim);
    assert.equal((await decrypt(s, sim, 0)).status, 201);
    assert.equal((await decrypt(s, sim, 1)).body.status, "CLOSED", "t = n 이면 전원이 내야 한다");
    assert.equal((await signed(s, "POST", `/internal/elections/${sim.election.id}/seal`)).body.status, "SEALED");
    assert.equal((await decrypt(s, sim, 2)).body.code, "SEALED");
    assert.equal(await db.partialDecryption.count({ where: { electionId: sim.election.id } }), 0);
  });
});

describe("전원 방식은 그대로다", () => {
  it("문턱 방식이 생기기 전에 저장된 선거와 게시판이 글자까지 같게 나가고 그대로 검증된다", async (t) => {
    const old = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "board-all-v1.json"), "utf8")) as BoardJson;
    const id = old.election.id;
    await db.partialDecryption.deleteMany({ where: { electionId: id } });
    await db.ballotEntry.deleteMany({ where: { electionId: id } });
    await db.boxElection.deleteMany({ where: { id } });
    // 예전 서비스가 저장해 둔 그대로의 행: 시작값은 genesis(id), 선거 정보에는 trustees 만 있다
    await db.boxElection.create({
      data: {
        id, election: old.election as unknown as prismaPkg.Prisma.InputJsonObject, opensAt: new Date(Date.now() - 7200_000), closesAt: new Date(Date.now() - 3600_000),
        phase: "TALLIED", count: old.entries.length, headHash: old.entries[old.entries.length - 1].chainHash, tally: old.tally as unknown as prismaPkg.Prisma.InputJsonObject,
      },
    });
    let prev = genesis(id);
    await db.ballotEntry.createMany({
      data: old.entries.map((en, index) => {
        const row = { electionId: id, index, ...en, prevHash: prev };
        prev = en.chainHash;
        return row;
      }),
    });
    const got = await getBoard(s, { election: old.election } as Sim);
    // 선거 정보와 기록은 글자까지 같다. 결과(tally)는 jsonb 가 항목 순서를 바꿔 돌려주므로(예전에도 그랬다) 값으로 견준다.
    assert.equal(JSON.stringify({ ...got, tally: null }), JSON.stringify({ ...old, tally: null }), "한 글자도 다르지 않다");
    assert.deepEqual(got.tally, old.tally);
    assert.equal(got.tally!.trustees, undefined);
    assert.deepEqual(verifyBoard(got), old.tally!.counts);
    const info = (await http(s, "GET", `/v1/elections/${id}`)).body;
    assert.deepEqual(info.decryptions, { submitted: [], required: old.election.trustees!.length });
    assert.equal(info.status, "TALLIED");
    verifyWithPython(t, got);
  });

  it("새로 등록한 전원 방식의 선거는 시작값과 응답의 모양이 예전과 같다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 2 });
    const reg = await register(s, sim);
    assert.equal(reg.body.head.chainHash, genesis(sim.election.id));
    assert.deepEqual(Object.keys(reg.body.election), ["id", "title", "allowRevote", "contests", "issuerKey", "trustees"]);
    assert.deepEqual(reg.body.decryptions, { submitted: [], required: 2 });
    assert.equal((await vote(s, sim, issue(sim), [0])).status, 201);
    await close(s, sim);
    assert.deepEqual((await decrypt(s, sim, 1)).body, { status: "CLOSED", submitted: [1], required: 2 });
    assert.deepEqual((await decrypt(s, sim, 0)).body, { status: "TALLIED", submitted: [0, 1], required: 2 });
    const done = await getBoard(s, sim);
    assert.equal(done.tally!.trustees, undefined);
    assert.deepEqual(Object.keys(done.tally!).sort(), ["counts", "decryptions"]);
    assert.deepEqual(verifyBoard(done), [[1, 0]]);
  });
});
