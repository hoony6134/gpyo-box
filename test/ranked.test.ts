import { boardHead, castVote, contestShape, rankedOutcome, rankedTuples, trusteeDecrypt, verifyBoard, type BoardJson, type Choice } from "gpyo-crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ballotChars, MAX_BALLOT_CHARS } from "../src/validate.js";
import { allowRevote, close, decrypt, getBoard, getBoardPaged, http, issue, makeElection, register, startServer, vote, type Server, type Sim } from "./helpers.js";

const VERIFY_PY = process.env.GPYO_VERIFY ?? join(process.cwd(), "..", "gpyo-verify", "verify.py");
const outDir = mkdtempSync(join(tmpdir(), "gpyo-box-ranked-"));

/** 독립 검증기(파이썬)의 --json 출력. 검증기가 없으면 건너뛴다. */
function verifyWithPython(t: { skip: (m: string) => void }, board: BoardJson): { counts: number[][]; ranked: Record<string, { status: string; winner: number | null }> } | null {
  if (!existsSync(VERIFY_PY)) { t.skip(`gpyo-verify 가 없습니다: ${VERIFY_PY}`); return null; }
  const file = join(outDir, `${board.election.id}.json`);
  writeFileSync(file, JSON.stringify(board));
  return JSON.parse(execFileSync("python3", ["-I", VERIFY_PY, file, "--json"], { encoding: "utf8" }));
}

let s: Server;
before(async () => { s = await startServer(); });
after(async () => { await s.app.close(); });

const path = (sim: Sim, rest = "") => `/v1/elections/${sim.election.id}${rest}`;

describe("순위 선택 문항의 등록", () => {
  it("순위 설정이 선거 정보에 그대로 남는다", async () => {
    const sim = await makeElection({ contests: [{ n: 4, type: "ranked", depth: 2, allowBlank: true, denominator: "continuing", tieBreak: "stop" }, 2], revote: false, trustees: 1 });
    assert.equal((await register(s, sim)).status, 200);
    const g = await http(s, "GET", path(sim));
    assert.deepEqual(g.body.election, sim.election);
    assert.deepEqual(Object.keys(g.body.election.contests[0]), ["title", "options", "type", "depth", "allowBlank", "denominator", "tieBreak"]);
    assert.deepEqual(Object.keys(g.body.election.contests[1]), ["title", "options"], "단일 선택 문항은 예전 모양 그대로");
  });

  it("잘못된 순위 설정은 400 BAD_ELECTION", async () => {
    const bad = async (c: Record<string, unknown>, why: string) => {
      const sim = await makeElection({ contests: [3], revote: false, trustees: 1 });
      const election = structuredClone(sim.election) as unknown as { contests: Record<string, unknown>[] };
      Object.assign(election.contests[0], c);
      const r = await register(s, sim, { election: election as never });
      assert.equal(r.status, 400, why);
      assert.equal(r.body.code, "BAD_ELECTION", why);
      assert.equal((await http(s, "GET", path(sim))).status, 404, why);
    };
    await bad({ type: "approval" }, "모르는 유형");
    await bad({ type: "ranked", depth: 4 }, "순위 수가 선택지 수보다 많음");
    await bad({ type: "ranked", depth: 0 }, "순위 수 0");
    await bad({ type: "ranked", depth: 1.5 }, "정수가 아닌 순위 수");
    await bad({ type: "ranked", allowBlank: "yes" }, "기권 허용이 참·거짓이 아님");
    await bad({ type: "ranked", denominator: "all" }, "모르는 분모");
    await bad({ type: "ranked", tieBreak: "coin" }, "모르는 동률 처리");
    await bad({ depth: 2 }, "단일 선택 문항에 순위 수");
    await bad({ tieBreak: "stop" }, "단일 선택 문항에 개표 규칙");
    await bad({ type: "ranked", options: Array.from({ length: 17 }, (_, i) => `후보 ${i}`) }, "칸이 256개를 넘음 (17² = 289)");
  });

  it("표가 길이 상한을 넘는 선거는 등록되지 않는다", async () => {
    // 후보 16명 순위 선택 두 문항 = 512칸 → 표 한 장이 약 21만 자
    const two = await makeElection({ contests: [{ n: 16, type: "ranked" }, { n: 16, type: "ranked" }], revote: false, trustees: 1 });
    assert.ok(ballotChars(two.election) > MAX_BALLOT_CHARS);
    const r = await register(s, two);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "BAD_ELECTION");
  });
});

describe("순위 선택 선거 한 번", () => {
  let sim: Sim;
  const k = 4;
  const tuples = rankedTuples(k, 2, true); // [] [0] … [3] [0,1] …
  const truth = [tuples.map(() => 0), [0, 0]];
  const cast = async (ranking: number[], yesNo: number) => {
    const r = await vote(s, sim, issue(sim), [ranking, yesNo]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    truth[0][tuples.findIndex((t) => t.join() === ranking.join())]++;
    truth[1][yesNo]++;
    return r;
  };

  it("순위를 적은 표, 2순위를 비운 표, 기권표를 받는다", async () => {
    sim = await makeElection({ contests: [{ n: k, type: "ranked", depth: 2, allowBlank: true, denominator: "continuing", tieBreak: "stop" }, 2], revote: false, trustees: 2 });
    assert.equal((await register(s, sim)).status, 200);
    // 1순위: 후보0 4표, 후보1 3표, 후보2 2표, 후보3 1표 → 과반(6) 없음 → 후보3, 후보2 차례로 탈락
    const ballots: [number[], number][] = [
      [[0, 1], 0], [[0, 2], 1], [[0], 0], [[0, 3], 0],
      [[1, 0], 1], [[1, 2], 0], [[1], 1],
      [[2, 1], 0], [[2, 1], 0],
      [[3, 1], 1],
      [[], 0],
    ];
    for (const [ranking, yn] of ballots) {
      const r = await cast(ranking, yn);
      assert.equal(r.body.receipt, r.receipt);
    }
    assert.equal((await http(s, "GET", path(sim))).body.head.count, ballots.length);
  });

  it("표의 길이는 칸 수로 정해진 값과 같다", async () => {
    const v = castVote(sim.election, "ab".repeat(32), [[1, 0], 0]);
    assert.equal(v.ballot.length, ballotChars(sim.election));
    assert.equal(contestShape(sim.election.contests[0]).cells, 1 + k * k);
  });

  it("허용되지 않는 표는 400 BAD_BALLOT", async () => {
    const t = issue(sim);
    const post = (ballot: unknown) => http(s, "POST", path(sim, "/ballots"), { token: t.token, signature: t.signature, ballot });
    // 같은 후보·같은 위원 키이지만 단일 선택으로 정의한 선거에서 만든 표: 칸 수가 다르다
    const asChoice = { ...sim.election, contests: [{ title: sim.election.contests[0].title, options: sim.election.contests[0].options }, sim.election.contests[1]] };
    assert.equal((await post(castVote(asChoice, t.token, [1, 0]).ballot)).body.code, "BAD_BALLOT");
    // 기권을 허용하지 않는 설정으로 만든 표: 칸 수가 하나 모자란다
    const noBlank = { ...sim.election, contests: [{ ...sim.election.contests[0], allowBlank: false }, sim.election.contests[1]] };
    assert.equal((await post(castVote(noBlank, t.token, [[1, 0], 0]).ballot)).body.code, "BAD_BALLOT");
    // 칸 수는 같지만 순위 수가 다른 설정(후보 17명, 1순위만 = 17칸)으로 만든 표: 문맥이 달라 증명이 맞지 않는다
    const sameCells = { ...sim.election, contests: [{ title: "x", options: Array.from({ length: 17 }, (_, i) => `o${i}`), type: "ranked" as const, depth: 1 }, sim.election.contests[1]] };
    assert.equal(contestShape(sameCells.contests[0]).cells, 17);
    assert.equal((await post(castVote(sameCells, t.token, [[3], 0]).ballot)).body.code, "BAD_BALLOT");
    // 두 칸에 1을 넣으려는 시도 (한 칸의 암호문을 다른 칸에 복사)
    const good = castVote(sim.election, t.token, [[2, 3], 1]).ballot;
    const w = JSON.parse(good);
    w[1][0][0][5] = w[1][0][0][6];
    assert.equal((await post(JSON.stringify(w))).body.code, "BAD_BALLOT");
    // 같은 후보를 두 번 적은 순위, 없는 후보는 표로 만들 수조차 없다
    assert.throws(() => castVote(sim.election, t.token, [[1, 1], 0]));
    assert.throws(() => castVote(sim.election, t.token, [[4], 0]));
    assert.throws(() => castVote(sim.election, t.token, [1 as Choice, 0]));
    // 거부된 뒤에도 투표권은 쓸 수 있다
    assert.equal((await post(good)).status, 201);
    truth[0][tuples.findIndex((x) => x.join() === "2,3")]++; truth[1][1]++;
  });

  it("게시판을 나눠 받아도 한 번에 받은 것과 같다", async () => {
    const whole = await getBoard(s, sim);
    const { board, pages } = await getBoardPaged(s, sim);
    assert.deepEqual(board, whole);
    assert.equal(pages, 1);
    const tail = await http(s, "GET", path(sim, `/board?from=${whole.entries.length - 2}`));
    assert.deepEqual(tail.body.entries, whole.entries.slice(-2));
    assert.deepEqual(tail.body.page, { from: whole.entries.length - 2, next: null, count: whole.entries.length, chainHash: whole.entries.at(-1)!.chainHash });
    const past = await http(s, "GET", path(sim, "/board?from=999"));
    assert.deepEqual(past.body.entries, []);
    assert.equal(past.body.page.next, null);
    assert.equal((await http(s, "GET", path(sim, "/board?from=-1"))).status, 400);
    assert.equal((await http(s, "GET", path(sim, "/board?from=abc"))).status, 400);
    assert.equal((await http(s, "GET", "/v1/elections/no-such-election/board?from=0")).status, 404);
  });

  it("복호화 조각의 모양은 조합 수를 따른다", async () => {
    await close(s, sim);
    const board = await getBoard(s, sim);
    const s0 = trusteeDecrypt(board, 0, sim.xs[0], boardHead(board));
    assert.equal(s0[0].length, 1 + k * k);
    assert.equal(s0[1].length, 2);
    const post = (body: unknown) => http(s, "POST", path(sim, "/decryptions"), body);
    // 후보 수만큼만 낸 조각은 모양이 틀리다
    assert.equal((await post({ trustee: 0, shares: [s0[0].slice(0, k), s0[1]] })).status, 400);
    const swapped = structuredClone(s0);
    [swapped[0][1], swapped[0][2]] = [swapped[0][2], swapped[0][1]];
    assert.equal((await post({ trustee: 0, shares: swapped })).body.code, "BAD_PROOF");
    assert.equal((await post({ trustee: 0, shares: s0 })).status, 201);
    assert.deepEqual((await decrypt(s, sim, 1, board)).body, { status: "TALLIED", submitted: [0, 1], required: 2 });
  });

  it("조합별 표 수가 맞고, 탈락·이양을 다시 계산할 수 있다", async (t) => {
    const board = await getBoard(s, sim);
    assert.deepEqual(board.tally!.counts, truth);
    assert.deepEqual(verifyBoard(board), truth);
    assert.equal(board.tally!.decryptions[0].length, 1 + k * k);
    const out = rankedOutcome(board.election.contests[0], board.tally!.counts[0]);
    assert.equal(out.blank, 1);
    assert.equal(out.valid, 11);
    assert.deepEqual(out.rounds.map((r) => r.tallies), [[4, 3, 3, 1], [4, 4, 3, null], [4, 6, null, null]]);
    assert.deepEqual(out.rounds.map((r) => r.eliminated), [3, 2, null]);
    assert.deepEqual(out.rounds.map((r) => r.exhausted), [0, 0, 1]);
    assert.deepEqual([out.status, out.winner], ["elected", 1]);
    const py = verifyWithPython(t, board);
    if (py) {
      assert.deepEqual(py.counts, truth);
      assert.deepEqual([py.ranked["0"].status, py.ranked["0"].winner], ["elected", 1]);
    }
  });
});

describe("순위 선택과 재투표", () => {
  it("순위를 고쳐 내면 마지막 표만 집계된다", async (t) => {
    allowRevote(t);
    const sim = await makeElection({ contests: [{ n: 3, type: "ranked" }], revote: true, trustees: 2 });
    await register(s, sim);
    const tuples = rankedTuples(3, 2), truth = tuples.map(() => 0);
    const a = issue(sim), b = issue(sim);
    assert.equal((await vote(s, sim, a, [[0, 1]])).body.revision, 0);
    assert.equal((await vote(s, sim, b, [[2]])).body.revision, 0);
    assert.equal((await vote(s, sim, a, [[1, 2]])).body.revision, 1);
    truth[tuples.findIndex((x) => x.join() === "1,2")]++; truth[tuples.findIndex((x) => x.join() === "2")]++;
    await close(s, sim);
    const board = await getBoard(s, sim);
    assert.equal((await decrypt(s, sim, 0, board)).status, 201);
    assert.equal((await decrypt(s, sim, 1, board)).body.status, "TALLIED");
    const done = await getBoard(s, sim);
    assert.deepEqual(verifyBoard(done), [truth]);
    verifyWithPython(t, done);
  });
});

describe("크기와 쪽 나누기", () => {
  it("후보 16명(256칸) 표도 본문 상한 안에서 받는다", async () => {
    const sim = await makeElection({ contests: [{ n: 16, type: "ranked" }], revote: false, trustees: 1 });
    assert.equal((await register(s, sim)).status, 200);
    const t = issue(sim), v = castVote(sim.election, t.token, [[15, 0]]);
    assert.equal(v.ballot.length, ballotChars(sim.election));
    assert.equal(v.ballot.length, 105_107);
    const body = JSON.stringify({ token: t.token, signature: t.signature, ballot: v.ballot });
    assert.ok(body.length < 512 * 1024, `요청 본문 ${body.length}자`);
    const r = await http(s, "POST", path(sim, "/ballots"), body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
  });

  it("한 쪽에 다 들어가지 않으면 게시판이 여러 쪽으로 나뉜다", async (t) => {
    // 기본 분량(300만 자)으로는 9칸 표가 600장 넘게 들어가므로, 시험에서는 한 쪽을 표 석 장 분량으로 줄인다.
    const sim = await makeElection({ contests: [{ n: 3, type: "ranked" }], revote: false, trustees: 1 });
    await register(s, sim);
    const perPage = 3, N = 8;
    process.env.BOARD_PAGE_CHARS = String(perPage * (ballotChars(sim.election) + 1000));
    t.after(() => { delete process.env.BOARD_PAGE_CHARS; });
    for (let i = 0; i < N; i++) assert.equal((await vote(s, sim, issue(sim), [[i % 3]])).status, 201);
    const first = await http(s, "GET", path(sim, "/board?from=0"));
    assert.equal(first.body.entries.length, perPage);
    assert.deepEqual(first.body.page, { from: 0, next: perPage, count: N, chainHash: (await http(s, "GET", path(sim))).body.head.chainHash });
    const { board, pages } = await getBoardPaged(s, sim);
    assert.equal(pages, 3);
    assert.deepEqual(board, await getBoard(s, sim));
    await close(s, sim);
    assert.equal((await decrypt(s, sim, 0, board)).body.status, "TALLIED");
    const done = await getBoardPaged(s, sim);
    // 쪽마다 개표 결과가 함께 오므로 그만큼 기록이 덜 실린다 (석 장 → 두 장)
    assert.equal(done.pages, 4);
    assert.ok(done.board.tally);
    assert.deepEqual(verifyBoard(done.board), [[3, 3, 2, 0, 0, 0, 0, 0, 0]]);
  });

  it("기본 분량이면 한 쪽은 응답 크기 상한(4.5 MB)보다 작다", () => {
    for (const n of [2, 3, 5, 8, 16]) {
      const one = 5 + 410 * n * n + 142 + 1000, perPage = Math.max(1, Math.floor(3_000_000 / one));
      assert.ok(perPage * one <= 3_000_000 || perPage === 1);
    }
  });
});
