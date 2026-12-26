import prismaPkg from "@prisma/client";
import { boardHead, castVote, genesis, token as tk, trusteeDecrypt, verifyBoard, type BoardJson } from "gpyo-crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { allowRevote, close, decrypt, getBoard, http, issue, makeElection, otherKey, pick, register, signed, startServer, vote, WEB_ORIGIN, type Server, type Sim } from "./helpers.js";

const VERIFY_PY = process.env.GPYO_VERIFY ?? join(process.cwd(), "..", "gpyo-verify", "verify.py");
const outDir = mkdtempSync(join(tmpdir(), "gpyo-box-"));

/** 독립 검증기(파이썬)로 게시판 파일을 검증한다. 검증기가 없으면 건너뛴다(CI 에서는 받아 둔다). */
function verifyWithPython(t: { skip: (m: string) => void }, board: BoardJson) {
  if (!existsSync(VERIFY_PY)) return t.skip(`gpyo-verify 가 없습니다: ${VERIFY_PY}`);
  const file = join(outDir, `${board.election.id}.json`);
  writeFileSync(file, JSON.stringify(board));
  const out = execFileSync("python3", ["-I", VERIFY_PY, file], { encoding: "utf8" }); // 종료 코드가 0 이 아니면 예외
  assert.match(out, /검증 성공/);
}

let s: Server;
const db = new prismaPkg.PrismaClient();
before(async () => { s = await startServer(); });
after(async () => { await s.app.close(); await db.$disconnect(); });

const path = (sim: Sim, rest = "") => `/v1/elections/${sim.election.id}${rest}`;

describe("내부 호출 서명", () => {
  it("서명이 없거나 틀리면 401", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    const p = `/internal/elections/${sim.election.id}`, body = { election: sim.election, opensAt: sim.opensAt, closesAt: sim.closesAt };
    const none = await http(s, "PUT", p, body);
    assert.equal(none.status, 401);
    assert.equal(none.body.code, "BAD_SIGNATURE");
    assert.equal(typeof none.body.message, "string");
    assert.equal((await signed(s, "PUT", p, body, otherKey.secretKey)).status, 401, "다른 키로 한 서명");
    assert.equal((await http(s, "PUT", p, body, { "x-gpyo-signature": "zz" })).status, 401, "16진이 아님");
    // 다른 본문에 한 서명을 붙여 보낸다
    const ok = await signed(s, "PUT", p, body);
    assert.equal(ok.status, 200);
    const stolen = await signed(s, "PUT", p, { ...body, closesAt: new Date(Date.now() + 7200_000).toISOString() }, otherKey.secretKey);
    assert.equal(stolen.status, 401);
    // 다른 경로에 한 서명
    assert.equal((await signed(s, "POST", p + "/seal", undefined, otherKey.secretKey)).status, 401);
    assert.equal((await http(s, "GET", path(sim))).body.status, "OPEN", "거부된 요청은 아무것도 바꾸지 않는다");
  });

  it("위원 키 증명이 틀린 선거는 등록되지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    const bad = structuredClone(sim.election);
    bad.trustees![0].pok.z = bad.trustees![1].pok.z;
    const r = await register(s, sim, { election: bad });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "BAD_ELECTION");
    assert.equal((await register(s, sim, { opensAt: sim.closesAt, closesAt: sim.opensAt })).status, 400, "시각 순서");
    assert.equal((await http(s, "GET", path(sim))).status, 404);
  });

  it("약한 발급 공개키로는 등록되지 않는다 (이미 저장된 선거는 그대로 읽힌다)", async () => {
    const sim = await makeElection({ contests: [2], revote: false });
    const { n } = sim.election.issuerKey;
    const short = (await tk.generateIssuerKey(1024)).n.toString(16);
    const weak: [string, { n: string; e: string }][] = [
      ["e = 1: 서명이 메시지 그대로다", { n, e: "1" }],
      ["e = 3", { n, e: "3" }],
      ["e 의 다른 표기", { n, e: "010001" }],
      ["1024비트 n", { n: short, e: "10001" }],
      ["짝수 n", { n: n.slice(0, -1) + "e", e: "10001" }],
      ["앞자리 0", { n: "0" + n, e: "10001" }],
    ];
    for (const [what, issuerKey] of weak) {
      const r = await register(s, sim, { election: { ...sim.election, issuerKey } });
      assert.equal(r.status, 400, what);
      assert.equal(r.body.code, "BAD_ELECTION", what);
    }
    assert.equal((await http(s, "GET", path(sim))).status, 404);
    assert.equal((await register(s, sim)).status, 200);
    // 표가 들어오기 전이라도 약한 키로 바꿀 수 없다
    assert.equal((await register(s, sim, { election: { ...sim.election, issuerKey: { n, e: "3" } } })).body.code, "BAD_ELECTION");
    // 이 검사가 생기기 전에 저장된 선거: 읽기와 마감 시각 변경은 그대로 된다
    const old = { ...sim.election, issuerKey: { n, e: "3" } };
    await db.boxElection.update({ where: { id: sim.election.id }, data: { election: old } });
    assert.deepEqual((await http(s, "GET", path(sim))).body.election.issuerKey, { n, e: "3" });
    assert.equal((await register(s, sim, { election: old, closesAt: new Date(Date.now() - 1000).toISOString() })).body.status, "CLOSED");
  });
});

describe("선거 한 번 (재투표 없음)", () => {
  let sim: Sim;
  const truth = [[0, 0, 0], [0, 0]];
  const cast = async (choices: number[]) => {
    const r = await vote(s, sim, issue(sim), choices);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    choices.forEach((c, k) => truth[k][c]++);
    return r;
  };

  it("등록하면 OPEN 이고 체인은 시작값", async () => {
    sim = await makeElection({ contests: [3, 2], revote: false });
    const r = await register(s, sim);
    assert.equal(r.status, 200);
    const g = await http(s, "GET", path(sim));
    assert.equal(g.status, 200);
    assert.deepEqual(g.body.election, sim.election);
    assert.equal(g.body.status, "OPEN");
    assert.equal(g.body.opensAt, sim.opensAt);
    assert.equal(g.body.closesAt, sim.closesAt);
    assert.deepEqual(g.body.head, { count: 0, chainHash: genesis(sim.election.id) });
  });

  it("표를 받고 검증 코드로 찾을 수 있다", async () => {
    for (let i = 0; i < 6; i++) {
      const r = await cast([pick(3), pick(2)]);
      assert.equal(r.body.receipt, r.receipt);
      assert.equal(r.body.revision, 0);
      assert.deepEqual(Object.keys(r.body).sort(), ["chainHash", "receipt", "revision"]);
      const found = await http(s, "GET", path(sim, `/receipts/${r.receipt}`));
      assert.deepEqual(found.body, { found: true, index: i, revision: 0, superseded: false });
      const head = (await http(s, "GET", path(sim))).body.head;
      assert.deepEqual(head, { count: i + 1, chainHash: r.body.chainHash });
    }
    assert.deepEqual((await http(s, "GET", path(sim, `/receipts/${"0".repeat(64)}`))).body, { found: false });
  });

  it("같은 투표권으로 두 번째 표는 409 TOKEN_USED", async () => {
    const t = issue(sim), c = [pick(3), pick(2)];
    assert.equal((await vote(s, sim, t, c)).status, 201);
    c.forEach((x, k) => truth[k][x]++);
    const again = await vote(s, sim, t, [0, 0]);
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "TOKEN_USED");
  });

  it("이미 쓴 투표권은 표의 증명을 보기 전에 거부하고, 같은 표의 재전송은 새로 적지 않는다", async () => {
    const t = issue(sim), c = [pick(3), pick(2)];
    assert.equal((await vote(s, sim, t, c)).status, 201);
    c.forEach((x, k) => truth[k][x]++);
    const count = (await http(s, "GET", path(sim))).body.head.count;
    const en = (await getBoard(s, sim)).entries.find((x) => x.token === t.token)!;
    // 같은 요청을 다시 보낸다 (응답을 못 받은 유권자, 또는 게시판의 값을 그대로 다시 보내는 사람)
    const again = await http(s, "POST", path(sim, "/ballots"), { token: en.token, signature: en.signature, ballot: en.ballot });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { receipt: en.receipt, revision: 0, chainHash: en.chainHash });
    assert.equal(again.headers.get("cache-control"), "no-store");
    // 길이는 맞지만 증명이 틀린 표: 증명을 검증했다면 BAD_BALLOT 이겠지만 그 전에 TOKEN_USED 로 끝난다
    const broken = en.ballot.replace(/[0-9a-f]"\]\]\]\]$/, (m) => (m[0] === "0" ? "1" : "0") + m.slice(1));
    assert.notEqual(broken, en.ballot);
    const used = await http(s, "POST", path(sim, "/ballots"), { token: en.token, signature: en.signature, ballot: broken });
    assert.equal(used.status, 409);
    assert.equal(used.body.code, "TOKEN_USED");
    // 쓰지 않은 투표권이면 같은 표가 증명 검증까지 가서 BAD_BALLOT 이 된다
    const fresh = issue(sim);
    assert.equal((await http(s, "POST", path(sim, "/ballots"), { token: fresh.token, signature: fresh.signature, ballot: broken })).body.code, "BAD_BALLOT");
    assert.equal((await http(s, "GET", path(sim))).body.head.count, count);
  });

  it("투표권 서명이 틀리면 403", async () => {
    const t = issue(sim);
    const flipped = t.signature.slice(0, -2) + (t.signature.endsWith("00") ? "01" : "00");
    const r = await vote(s, sim, { token: t.token, signature: flipped }, [0, 0]);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "BAD_TOKEN");
    // 다른 선거에서 발급받은 투표권
    const other = await makeElection({ contests: [3, 2], revote: false });
    assert.equal((await vote(s, sim, issue(other), [0, 0])).status, 403);
    // 서명 없는 임의의 토큰
    assert.equal((await vote(s, sim, { token: "ab".repeat(32), signature: "00".repeat(256) }, [0, 0])).status, 403);
  });

  it("증명이 틀린 표는 400", async () => {
    const a = issue(sim), b = issue(sim);
    const post = (ballot: unknown, t = a) => http(s, "POST", path(sim, "/ballots"), { token: t.token, signature: t.signature, ballot });
    // 남의 토큰으로 만든 표를 옮겨 붙인다 (문맥이 달라 증명이 맞지 않는다)
    const copied = await post(castVote(sim.election, b.token, [0, 0]).ballot);
    assert.equal(copied.status, 400);
    assert.equal(copied.body.code, "BAD_BALLOT");
    // 증명의 한 글자를 바꾼다
    const good = castVote(sim.election, a.token, [1, 1]).ballot;
    const v = JSON.parse(good);
    const z: string = v[1][0][2][1];
    v[1][0][2][1] = z.slice(0, -1) + (z.endsWith("0") ? "1" : "0");
    assert.equal((await post(JSON.stringify(v))).body.code, "BAD_BALLOT");
    // 한 칸의 암호문을 다른 칸과 바꾼다 (두 칸을 고른 것처럼 보이게 하려는 시도)
    const w = JSON.parse(good);
    w[1][0][0][0] = w[1][0][0][1];
    assert.equal((await post(JSON.stringify(w))).body.code, "BAD_BALLOT");
    // 표준 형태가 아닌 직렬화, 문항 수가 다른 표, JSON 이 아닌 값
    assert.equal((await post(JSON.stringify(JSON.parse(good), null, 1))).body.code, "BAD_BALLOT");
    assert.equal((await post(JSON.stringify([1, [JSON.parse(good)[1][0]]]))).body.code, "BAD_BALLOT");
    assert.equal((await post("표")).body.code, "BAD_BALLOT");
    assert.equal((await post(undefined)).status, 400);
    assert.equal((await http(s, "POST", path(sim, "/ballots"), "{깨진")).status, 400);
    // 거부된 뒤에도 투표권은 그대로 쓸 수 있다
    const ok = await post(good);
    assert.equal(ok.status, 201);
    truth[0][1]++; truth[1][1]++;
  });

  it("동시에 들어온 표도 체인이 이어진다", async () => {
    const before = (await http(s, "GET", path(sim))).body.head.count;
    const N = 24;
    const jobs = Array.from({ length: N }, () => ({ t: issue(sim), c: [pick(3), pick(2)] }));
    const rs = await Promise.all(jobs.map((j) => vote(s, sim, j.t, j.c)));
    rs.forEach((r) => assert.equal(r.status, 201, JSON.stringify(r.body)));
    jobs.forEach((j) => j.c.forEach((x, k) => truth[k][x]++));
    const board = await getBoard(s, sim);
    assert.equal(board.entries.length, before + N);
    assert.equal(new Set(board.entries.map((e) => e.chainHash)).size, before + N);
    // 같은 투표권을 동시에 여러 번 내도 한 장만 받는다
    const t = issue(sim);
    const dup = await Promise.all(Array.from({ length: 6 }, () => vote(s, sim, t, [0, 0])));
    assert.equal(dup.filter((r) => r.status === 201).length, 1);
    assert.equal(dup.filter((r) => r.status === 409 && r.body.code === "TOKEN_USED").length, 5);
    truth[0][0]++; truth[1][0]++;
  });

  it("마감 전에는 집계 대상·복호화를 받지 않는다", async () => {
    const a = await http(s, "GET", path(sim, "/aggregate"));
    assert.equal(a.status, 409);
    assert.equal(a.body.code, "NOT_CLOSED");
    const d = await decrypt(s, sim, 0);
    assert.equal(d.status, 409);
    assert.equal(d.body.code, "NOT_CLOSED");
    assert.equal((await getBoard(s, sim)).tally, null);
  });

  it("표가 들어온 뒤에는 마감 시각만 바꿀 수 있다", async () => {
    const e2 = { ...sim.election, title: "바뀐 제목" };
    const r = await register(s, sim, { election: e2 });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_LOCKED");
    assert.equal((await register(s, sim, { opensAt: new Date(Date.now() - 60_000).toISOString() })).status, 409);
    const later = new Date(Date.now() + 7200_000).toISOString();
    const ext = await register(s, sim, { closesAt: later });
    assert.equal(ext.status, 200);
    assert.equal(ext.body.closesAt, later);
  });

  it("마감 뒤에는 표를 받지 않는다", async () => {
    assert.equal((await close(s, sim)).body.status, "CLOSED");
    const r = await vote(s, sim, issue(sim), [0, 0]);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_NOT_OPEN");
    const head = (await http(s, "GET", path(sim))).body.head;
    assert.deepEqual((await http(s, "GET", path(sim, "/aggregate"))).body, head);
  });

  it("복호화 증명을 검증하고, 전원이 내면 결과를 만든다", async () => {
    const board = await getBoard(s, sim);
    const post = (body: unknown) => http(s, "POST", path(sim, "/decryptions"), body);
    const s0 = trusteeDecrypt(board, 0, sim.xs[0], boardHead(board));
    // 위원 0 의 조각을 위원 1 의 이름으로
    const wrong = await post({ trustee: 1, shares: s0 });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, "BAD_PROOF");
    // 조각 값을 바꾼다
    const forged = structuredClone(s0);
    forged[0][0].d = s0[0][1].d;
    assert.equal((await post({ trustee: 0, shares: forged })).body.code, "BAD_PROOF");
    assert.equal((await post({ trustee: 0, shares: [s0[0]] })).status, 400, "모양이 다름");
    assert.equal((await post({ trustee: 9, shares: s0 })).status, 400, "없는 위원");

    const r0 = await post({ trustee: 0, shares: s0 });
    assert.equal(r0.status, 201);
    assert.deepEqual(r0.body, { status: "CLOSED", submitted: [0], required: 3 });
    const twice = await post({ trustee: 0, shares: s0 });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, "ALREADY_SUBMITTED");
    // 이미 낸 위원의 번호로 온 요청은 조각을 검증하지 않고 거부한다 (엉터리 조각이어도 BAD_PROOF 가 아니다)
    const junk = s0.map((row) => row.map(() => ({ d: "00".repeat(32), proof: { c: "00".repeat(32), z: "00".repeat(32) } })));
    assert.equal((await post({ trustee: 0, shares: junk })).body.code, "ALREADY_SUBMITTED");
    assert.equal((await post({ trustee: 1, shares: junk })).body.code, "BAD_PROOF");
    // 복호화가 시작된 뒤에는 연장할 수 없다
    assert.equal((await register(s, sim, { closesAt: new Date(Date.now() + 3600_000).toISOString() })).body.code, "DECRYPTION_STARTED");

    assert.deepEqual((await decrypt(s, sim, 2, board)).body, { status: "CLOSED", submitted: [0, 2], required: 3 });
    assert.equal((await getBoard(s, sim)).tally, null);
    // 마지막 조각이 틀리면 결과가 만들어지지 않는다
    assert.equal((await post({ trustee: 1, shares: trusteeDecrypt(board, 0, sim.xs[0], boardHead(board)) })).body.code, "BAD_PROOF");
    assert.equal((await http(s, "GET", path(sim))).body.status, "CLOSED");
    assert.deepEqual((await decrypt(s, sim, 1, board)).body, { status: "TALLIED", submitted: [0, 1, 2], required: 3 });
  });

  it("게시판을 gpyo-crypto 와 독립 검증기가 모두 받아들인다", async (t) => {
    const board = await getBoard(s, sim);
    assert.equal(board.format, "gpyo-board/v1");
    assert.deepEqual(board.election, sim.election);
    assert.deepEqual(verifyBoard(board), truth);
    assert.deepEqual(board.tally!.counts, truth);
    assert.equal((await http(s, "GET", path(sim))).body.status, "TALLIED");
    verifyWithPython(t, board);
  });

  it("개표한 뒤에는 아무것도 바꿀 수 없다", async () => {
    assert.equal((await decrypt(s, sim, 0)).body.code, "ALREADY_TALLIED");
    assert.equal((await register(s, sim)).body.code, "ELECTION_FINISHED");
    assert.equal((await signed(s, "POST", `/internal/elections/${sim.election.id}/seal`)).body.code, "ALREADY_TALLIED");
    assert.equal((await vote(s, sim, issue(sim), [0, 0])).body.code, "ELECTION_NOT_OPEN");
  });
});

describe("투표 시간", () => {
  it("시작 전에는 받지 않고, 시작되면 받는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 1 });
    const soon = new Date(Date.now() + 3600_000).toISOString(), later = new Date(Date.now() + 7200_000).toISOString();
    assert.equal((await register(s, sim, { opensAt: soon, closesAt: later })).body.status, "PENDING");
    const t = issue(sim);
    const r = await vote(s, sim, t, [0]);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_NOT_OPEN");
    assert.equal((await register(s, sim)).body.status, "OPEN"); // 표가 없으므로 시각을 바꿀 수 있다
    assert.equal((await vote(s, sim, t, [0])).status, 201);
  });

  it("끝난 선거는 받지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 1 });
    const r0 = await register(s, sim, { opensAt: new Date(Date.now() - 7200_000).toISOString(), closesAt: new Date(Date.now() - 3600_000).toISOString() });
    assert.equal(r0.body.status, "CLOSED");
    const r = await vote(s, sim, issue(sim), [1]);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_NOT_OPEN");
    assert.equal((await http(s, "GET", path(sim))).body.head.count, 0);
  });

  it("없는 선거는 404", async () => {
    for (const p of ["", "/board", "/aggregate", `/receipts/${"0".repeat(64)}`]) {
      const r = await http(s, "GET", `/v1/elections/no-such-election${p}`);
      assert.equal(r.status, 404);
      assert.equal(r.body.code, "ELECTION_NOT_FOUND");
    }
    assert.equal((await http(s, "POST", "/v1/elections/no-such-election/ballots", { token: "ab".repeat(32), signature: "00", ballot: "x" })).status, 404);
  });
});

describe("재투표 허용", () => {
  it("재투표를 켠 선거는 기본으로 등록되지 않는다", async () => {
    const sim = await makeElection({ contests: [2], revote: true, trustees: 1 });
    const r = await register(s, sim);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "REVOTE_UNSUPPORTED");
    assert.equal((await http(s, "GET", path(sim))).status, 404);
    // 재투표 없이 등록한 뒤 표가 들어오기 전에 재투표를 켜는 쪽으로 바꾸는 것도 받지 않는다
    const plain = await makeElection({ contests: [2], revote: false, trustees: 1 });
    assert.equal((await register(s, plain)).status, 200);
    const flipped = await register(s, plain, { election: { ...plain.election, allowRevote: true } });
    assert.equal(flipped.status, 400);
    assert.equal(flipped.body.code, "REVOTE_UNSUPPORTED");
    assert.equal((await http(s, "GET", path(plain))).body.election.allowRevote, false);
  });

  it("예전에 등록된 재투표 선거는 첫 표만 받는다: 게시판에 공개된 투표권으로 남의 표를 덮어쓸 수 없다", async () => {
    const sim = await makeElection({ contests: [3], revote: true, trustees: 2 });
    process.env.GPYO_BOX_UNSAFE_ALLOW_REVOTE = "1"; // 이 방어가 들어오기 전에 등록된 선거를 만든다
    try { assert.equal((await register(s, sim)).status, 200); } finally { delete process.env.GPYO_BOX_UNSAFE_ALLOW_REVOTE; }
    const mine = issue(sim);
    assert.equal((await vote(s, sim, mine, [0])).status, 201);
    // 공격자는 투표 중인 게시판에서 token 과 signature 를 읽어, 그 토큰으로 다른 선택의 표를 만든다
    const seen = (await getBoard(s, sim)).entries[0];
    assert.equal(seen.token, mine.token);
    const forged = await http(s, "POST", path(sim, "/ballots"), { token: seen.token, signature: seen.signature, ballot: castVote(sim.election, seen.token, [2]).ballot });
    assert.equal(forged.status, 409);
    assert.equal(forged.body.code, "REVOTE_DISABLED");
    // 게시판에 있는 표를 그대로 다시 내면 새로 적지 않고 이미 있는 기록(revision 0)을 알려 줄 뿐이다
    const resent = await http(s, "POST", path(sim, "/ballots"), { token: seen.token, signature: seen.signature, ballot: seen.ballot });
    assert.deepEqual([resent.status, resent.body.revision], [200, 0]);
    assert.equal((await http(s, "GET", path(sim))).body.head.count, 1);
    // 마감 시각 변경(조기 종료)은 그대로 된다
    assert.equal((await close(s, sim)).body.status, "CLOSED");
    const board = await getBoard(s, sim);
    await decrypt(s, sim, 0, board);
    assert.equal((await decrypt(s, sim, 1, board)).body.status, "TALLIED");
    assert.deepEqual(verifyBoard(await getBoard(s, sim)), [[1, 0, 0]]);
  });

  it("revision 이 1씩 늘고 마지막 표만 집계된다", async (t) => {
    allowRevote(t);
    const sim = await makeElection({ contests: [3], revote: true, trustees: 2 });
    await register(s, sim);
    const truth = [0, 0, 0];
    for (let i = 0; i < 5; i++) {
      const tok = issue(sim);
      let c = pick(3);
      assert.equal((await vote(s, sim, tok, [c])).body.revision, 0);
      if (i % 2 === 0) {
        c = (c + 1) % 3;
        assert.equal((await vote(s, sim, tok, [c])).body.revision, 1);
        c = (c + 1) % 3;
        const r = await vote(s, sim, tok, [c]);
        assert.equal(r.status, 201);
        assert.equal(r.body.revision, 2);
      }
      truth[c]++;
    }
    // 같은 투표권으로 동시에 고쳐 내면 revision 이 겹치지 않는다
    const tok = issue(sim);
    const rs = await Promise.all(Array.from({ length: 5 }, () => vote(s, sim, tok, [2])));
    rs.forEach((r) => assert.equal(r.status, 201, JSON.stringify(r.body)));
    assert.deepEqual(rs.map((r) => r.body.revision).sort(), [0, 1, 2, 3, 4]);
    truth[2]++;

    await close(s, sim);
    const board = await getBoard(s, sim);
    assert.equal(board.entries.length, 5 + 3 * 2 + 5);
    assert.equal((await decrypt(s, sim, 0, board)).status, 201);
    assert.equal((await decrypt(s, sim, 1, board)).body.status, "TALLIED");
    const done = await getBoard(s, sim);
    assert.deepEqual(verifyBoard(done), [truth]);
    verifyWithPython(t, done);
  });

  it("한 투표권으로 낼 수 있는 표의 수에 상한이 있고, 같은 표는 몇 번을 보내도 한 번만 적는다", async (t) => {
    allowRevote(t);
    const sim = await makeElection({ contests: [3], revote: true, trustees: 2 });
    await register(s, sim);
    const tok = issue(sim);
    // 같은 표를 동시에 여러 번 보낸다: 한 번만 기록되고 나머지는 그 기록을 다시 알려 준다
    const first = castVote(sim.election, tok.token, [0]);
    const body = { token: tok.token, signature: tok.signature, ballot: first.ballot };
    const same = await Promise.all(Array.from({ length: 6 }, () => http(s, "POST", path(sim, "/ballots"), body)));
    assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 201], JSON.stringify(same.map((r) => r.body)));
    same.forEach((r) => assert.deepEqual(r.body, { receipt: first.receipt, revision: 0, chainHash: same[0].body.chainHash }));
    assert.equal((await http(s, "GET", path(sim))).body.head.count, 1);
    // 기본 상한은 다섯 장 (revision 0~4)
    for (let rev = 1; rev < 5; rev++) assert.equal((await vote(s, sim, tok, [rev % 3])).body.revision, rev);
    const over = await vote(s, sim, tok, [2]);
    assert.equal(over.status, 409);
    assert.equal(over.body.code, "REVISION_LIMIT");
    // 상한에 닿은 투표권은 증명을 보기 전에 거부한다
    const junk = await http(s, "POST", path(sim, "/ballots"), { ...body, ballot: "0".repeat(first.ballot.length) });
    assert.equal(junk.body.code, "REVISION_LIMIT");
    // 이미 기록된 표의 재전송은 상한과 상관없이 그 기록을 알려 준다
    const again = await http(s, "POST", path(sim, "/ballots"), body);
    assert.equal(again.status, 200);
    assert.equal(again.body.revision, 0);
    assert.equal((await http(s, "GET", path(sim))).body.head.count, 5);
    // 검증 코드 조회는 그 표가 뒤의 표로 대체됐는지도 알려 준다
    const receiptOf = async (r: string) => (await http(s, "GET", path(sim, `/receipts/${r}`))).body;
    assert.deepEqual(await receiptOf(first.receipt), { found: true, index: 0, revision: 0, superseded: true });
    const board5 = await getBoard(s, sim);
    assert.deepEqual(await receiptOf(board5.entries[3].receipt), { found: true, index: 3, revision: 3, superseded: true });
    assert.deepEqual(await receiptOf(board5.entries[4].receipt), { found: true, index: 4, revision: 4, superseded: false });
    // 다른 투표권은 그대로 받는다. 상한은 MAX_REVISIONS 로 바꾼다
    process.env.MAX_REVISIONS = "2";
    t.after(() => { delete process.env.MAX_REVISIONS; });
    const other = issue(sim);
    assert.equal((await vote(s, sim, other, [1])).body.revision, 0);
    assert.equal((await vote(s, sim, other, [2])).body.revision, 1);
    assert.equal((await vote(s, sim, other, [0])).body.code, "REVISION_LIMIT");

    await close(s, sim);
    const board = await getBoard(s, sim);
    assert.equal(board.entries.length, 7);
    await decrypt(s, sim, 0, board);
    assert.equal((await decrypt(s, sim, 1, board)).body.status, "TALLIED");
    // tok 의 마지막 표는 revision 4 (선택지 1), other 의 마지막 표는 선택지 2
    assert.deepEqual(verifyBoard(await getBoard(s, sim)), [[0, 1, 1]]);
  });
});

describe("개표 위원이 동시에 제출", () => {
  it("전원이 한꺼번에 내도 결과가 만들어진다", async (t) => {
    const sim = await makeElection({ contests: [2, 2], revote: false, trustees: 4 });
    await register(s, sim);
    const truth = [[0, 0], [0, 0]];
    await Promise.all(Array.from({ length: 8 }, async () => {
      const c = [pick(2), pick(2)];
      assert.equal((await vote(s, sim, issue(sim), c)).status, 201);
      c.forEach((x, k) => truth[k][x]++);
    }));
    await close(s, sim);
    const board = await getBoard(s, sim);
    const rs = await Promise.all([0, 1, 2, 3].map((i) => decrypt(s, sim, i, board)));
    rs.forEach((r) => assert.equal(r.status, 201, JSON.stringify(r.body)));
    const g = (await http(s, "GET", path(sim))).body;
    assert.equal(g.status, "TALLIED");
    assert.deepEqual(g.decryptions, { submitted: [0, 1, 2, 3], required: 4 });
    const done = await getBoard(s, sim);
    assert.deepEqual(verifyBoard(done), truth);
    verifyWithPython(t, done);
  });

  it("표가 한 장도 없는 선거도 개표된다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 2 });
    await register(s, sim);
    await close(s, sim);
    assert.equal((await decrypt(s, sim, 0)).status, 201);
    assert.equal((await decrypt(s, sim, 1)).body.status, "TALLIED");
    assert.deepEqual(verifyBoard(await getBoard(s, sim)), [[0, 0]]);
  });

  it("조각이 다 모였는데 결과를 만들던 요청이 끊겼으면, 이미 낸 위원의 재요청으로 결과를 만든다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 3 });
    await register(s, sim);
    for (const c of [0, 1, 1]) assert.equal((await vote(s, sim, issue(sim), [c])).status, 201);
    await close(s, sim);
    const board = await getBoard(s, sim);
    assert.equal((await decrypt(s, sim, 0, board)).body.status, "CLOSED");
    // 조각이 모이기 전에는 이미 낸 위원의 재요청이 아무 일도 하지 않는다
    assert.equal((await decrypt(s, sim, 0, board)).body.code, "ALREADY_SUBMITTED");
    assert.equal((await decrypt(s, sim, 1, board)).body.status, "CLOSED");
    // 마지막 조각은 저장됐지만 결과를 만들기 전에 요청이 끊긴 상태 (시간 제한·인스턴스 종료)를 만든다
    await db.partialDecryption.create({ data: { electionId: sim.election.id, trustee: 2, shares: trusteeDecrypt(board, 2, sim.xs[2], boardHead(board)) } });
    const stuck = (await http(s, "GET", path(sim))).body;
    assert.equal(stuck.status, "CLOSED");
    assert.deepEqual(stuck.decryptions, { submitted: [0, 1, 2], required: 3 });
    assert.equal((await getBoard(s, sim)).tally, null);
    // 이미 낸 위원이 다시 보내면 저장된 조각으로 결과를 만든다. 요청에 실린 조각은 쓰지 않는다 (모양만 맞는 값을 보낸다)
    const shares = trusteeDecrypt(board, 1, sim.xs[1], boardHead(board)).map((row) => row.map(() => ({ d: "00".repeat(32), proof: { c: "00".repeat(32), z: "00".repeat(32) } })));
    const again = await http(s, "POST", path(sim, "/decryptions"), { trustee: 1, shares });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.deepEqual(again.body, { status: "TALLIED", submitted: [0, 1, 2], required: 3 });
    assert.equal((await decrypt(s, sim, 1, board)).body.code, "ALREADY_TALLIED");
    assert.deepEqual(verifyBoard(await getBoard(s, sim)), [[1, 2]]);
  });
});

describe("미개표 종결", () => {
  it("종결하면 복호화와 표를 받지 않고, 받아 둔 조각을 지운다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 2 });
    await register(s, sim);
    assert.equal((await vote(s, sim, issue(sim), [1])).status, 201);
    await close(s, sim);
    assert.equal((await decrypt(s, sim, 0)).status, 201);
    assert.equal((await http(s, "POST", `/internal/elections/${sim.election.id}/seal`)).status, 401);
    const sealed = await signed(s, "POST", `/internal/elections/${sim.election.id}/seal`);
    assert.equal(sealed.status, 200);
    assert.equal(sealed.body.status, "SEALED");
    assert.deepEqual(sealed.body.decryptions, { submitted: [], required: 2 });
    const d = await decrypt(s, sim, 1);
    assert.equal(d.status, 409);
    assert.equal(d.body.code, "SEALED");
    assert.equal((await vote(s, sim, issue(sim), [0])).status, 409);
    const board = await getBoard(s, sim);
    assert.equal(board.entries.length, 1, "암호문은 남는다");
    assert.equal(board.tally, null);
    assert.equal(await db.partialDecryption.count({ where: { electionId: sim.election.id } }), 0);
  });
});

describe("기록을 남기지 않는다", () => {
  it("쿠키를 주지 않고, CORS 는 WEB_ORIGIN 만 허용한다", async () => {
    const sim = await makeElection({ contests: [2], revote: false, trustees: 1 });
    await register(s, sim);
    const r = await vote(s, sim, issue(sim), [0]);
    assert.equal(r.headers.get("set-cookie"), null);
    assert.equal(r.headers.get("x-powered-by"), null);
    assert.equal(r.headers.get("access-control-allow-origin"), WEB_ORIGIN);
    assert.equal(r.headers.get("access-control-allow-credentials"), null);
    const pre = await fetch(s.url + path(sim, "/ballots"), { method: "OPTIONS", headers: { origin: "https://evil.test", "access-control-request-method": "POST" } });
    assert.equal(pre.headers.get("access-control-allow-origin"), WEB_ORIGIN, "다른 출처를 되돌려 주지 않는다");
    assert.equal(pre.headers.get("set-cookie"), null);
  });

  it("DB 에 시각·주소·식별자 컬럼이 없다", async () => {
    const cols = await db.$queryRaw<{ table_name: string; column_name: string; data_type: string }[]>`
      SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name IN ('BoxElection', 'BallotEntry', 'PartialDecryption')`;
    const names = (t: string) => cols.filter((c) => c.table_name === t).map((c) => c.column_name).sort();
    assert.deepEqual(names("BallotEntry"), ["ballot", "chainHash", "electionId", "index", "prevHash", "receipt", "revision", "signature", "token"]);
    assert.deepEqual(names("PartialDecryption"), ["electionId", "shares", "trustee"]);
    // 시각 컬럼은 선거의 시작·마감 둘뿐이다
    const timed = cols.filter((c) => /time|date/i.test(c.data_type)).map((c) => `${c.table_name}.${c.column_name}`).sort();
    assert.deepEqual(timed, ["BoxElection.closesAt", "BoxElection.opensAt"]);
    assert.equal(cols.some((c) => c.data_type === "inet" || /^(ip.*|.*agent|user.*|student.*|e?mail|sub|.*At)$/i.test(c.column_name) && !/^(opens|closes)At$/.test(c.column_name)), false);
  });
});

describe("WEB_ORIGIN 목록", () => {
  it("쉼표로 나눈 출처만 허용하고, 비어 있으면 아무것도 허용하지 않는다", async () => {
    const { webOrigins } = await import("../src/app.js");
    assert.equal(webOrigins(undefined), false);
    assert.equal(webOrigins(" , "), false);
    assert.equal(webOrigins("https://a.test/"), "https://a.test");
    assert.deepEqual(webOrigins("https://a.test, https://b.test/"), ["https://a.test", "https://b.test"]);
  });
});
