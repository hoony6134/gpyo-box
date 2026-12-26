import { Injectable } from "@nestjs/common";
import prismaPkg, { type BoxElection, type Prisma } from "@prisma/client";
import {
  aggregateTrusted, chainNext, checkBallot, checkToken, checkTrusteeShares, contestShape, electionKey, genesisOf, keyMode, receiptOf, tallyFromAggregate,
  type BoardJson, type Ct, type ElectionJson, type RistrettoPoint, type ShareJson, type TallyJson,
} from "gpyo-crypto";
import { ApiError, badRequest } from "./errors.js";
import { PrismaService } from "./prisma.service.js";
import { ballotChars, isHex, isToken, MAX_BALLOT_CHARS, maxRevisions, normalizeElection, parseShares, parseTime, requireSoundIssuerKey, revoteEnabled } from "./validate.js";

type Tx = Prisma.TransactionClient;
export type BoxStatus = "PENDING" | "OPEN" | "CLOSED" | "TALLIED" | "SEALED";

const TX = { maxWait: 15_000, timeout: 20_000 };
/**
 * 게시판을 나눠 줄 때 한 번에 싣는 분량(글자 수). 서버리스 함수의 응답 크기 상한(4.5 MB)보다 넉넉히 작게 둔다.
 * BOARD_PAGE_CHARS 로 바꿀 수 있다.
 */
const PAGE_CHARS = 3_000_000;
const pageChars = () => {
  const n = Number(process.env.BOARD_PAGE_CHARS);
  return Number.isInteger(n) && n > 0 ? n : PAGE_CHARS;
};
/** 기록 한 줄에서 표를 뺀 나머지(토큰, 서명, 검증 코드, 체인 값, 구두점)의 넉넉한 길이 */
const ENTRY_OVERHEAD = 1_000;
const json = (v: unknown) => v as Prisma.InputJsonValue;

/** 한 번 검증해 둔 선거 정보. raw 는 저장된 값의 글자 그대로이고, 그것이 같을 때만 다시 쓴다. */
type Known = { raw: string; election: ElectionJson; h: RistrettoPoint; key: ReturnType<typeof keyMode> };
/** 합친 암호문과 집계 대상 표 수 */
type Aggregate = { agg: Ct<RistrettoPoint>[][]; counted: number };
const KNOWN_MAX = 64, AGGREGATES_MAX = 8;
/** 작은 기억 장소: 가득 차면 가장 오래 쓰지 않은 것부터 버린다. */
function remember<V>(map: Map<string, V>, key: string, value: V, max: number): V {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value!);
  return value;
}

const notFound = () => new ApiError(404, "ELECTION_NOT_FOUND", "선거를 찾을 수 없습니다.");
const notOpen = (status: BoxStatus) =>
  new ApiError(409, "ELECTION_NOT_OPEN", status === "PENDING" ? "아직 투표가 시작되지 않았습니다." : "투표가 끝났습니다.");
const changed = () => new ApiError(409, "BOARD_CHANGED", "처리하는 동안 게시판이 바뀌었습니다. 다시 시도해 주세요.");
const badSignature = () => new ApiError(401, "BAD_SIGNATURE", "요청 서명이 올바르지 않습니다.");
const staleSequence = (last: bigint) =>
  new ApiError(409, "STALE_SEQUENCE", "이미 받은 순번이거나 그보다 앞선 순번입니다. 더 큰 순번으로 새로 서명해 보내 주세요.", { "X-Gpyo-Seq": last.toString() });
const tokenUsed = () => new ApiError(409, "TOKEN_USED", "이미 사용한 투표권입니다.");
const revoteDisabled = () => new ApiError(409, "REVOTE_DISABLED", "이 투표함은 표 고쳐 내기를 받지 않습니다. 처음 낸 표가 그대로 집계됩니다.");
const revisionLimit = () => new ApiError(409, "REVISION_LIMIT", "이 투표권으로 표를 고쳐 낼 수 있는 횟수를 모두 썼습니다. 마지막으로 낸 표가 집계됩니다.");
const revoteUnsupported = () =>
  new ApiError(400, "REVOTE_UNSUPPORTED", "이 투표함은 표를 고쳐 낼 수 있는 선거(allowRevote)를 받지 않습니다. 투표권이 공개 게시판에 실려 남의 표를 덮어쓸 수 있기 때문입니다.");

export function statusOf(row: Pick<BoxElection, "phase" | "opensAt" | "closesAt">, now = new Date()): BoxStatus {
  if (row.phase === "TALLIED") return "TALLIED";
  if (row.phase === "SEALED") return "SEALED";
  if (now < row.opensAt) return "PENDING";
  return now < row.closesAt ? "OPEN" : "CLOSED";
}

@Injectable()
export class ElectionsService {
  // 선거 정보를 읽을 때마다 위원 키 증명(문턱 방식은 키 생성 의식 전체)을 다시 검증하면 누구나 값싼 조회로 계산을 시킬 수 있다.
  // 검증한 결과를 설정 버전별로 기억해 두고, 저장된 값이 글자까지 같을 때만 다시 쓴다.
  private readonly known = new Map<string, Known>();
  // 마감된 게시판의 합친 암호문. 머리(기록 수와 체인 값)마다 한 번만 계산한다.
  private readonly aggregates = new Map<string, Aggregate>();
  // 지금 돌고 있는 결과 만들기 (선거 id 별)
  private readonly finalizing = new Map<string, Promise<boolean>>();

  constructor(private readonly db: PrismaService) {}

  private knownOf(row: Pick<BoxElection, "id" | "configVersion" | "election">): Known {
    const k = `${row.id}#${row.configVersion}`, raw = JSON.stringify(row.election);
    const hit = this.known.get(k);
    if (hit && hit.raw === raw) return remember(this.known, k, hit, KNOWN_MAX);
    const election = normalizeElection(row.election, row.id); // 키 증명을 확인한다
    return remember(this.known, k, { raw, election, h: electionKey(election).h, key: keyMode(election) }, KNOWN_MAX);
  }

  private electionOf(row: Pick<BoxElection, "id" | "configVersion" | "election">): ElectionJson {
    return this.knownOf(row).election;
  }

  private async row(id: string): Promise<BoxElection> {
    const row = await this.db.boxElection.findUnique({ where: { id } });
    if (!row) throw notFound();
    return row;
  }

  /** 선거 행을 잠근다. 같은 선거의 쓰기(표 덧붙이기·설정 변경·복호화 제출)는 이 잠금으로 한 줄로 선다. */
  private async lock(tx: Tx, id: string): Promise<BoxElection | null> {
    await tx.$queryRaw`SELECT 1 FROM "BoxElection" WHERE "id" = ${id} FOR UPDATE`;
    return tx.boxElection.findUnique({ where: { id } });
  }

  private async submitted(id: string, client: Tx | PrismaService = this.db): Promise<number[]> {
    const rows = await client.partialDecryption.findMany({ where: { electionId: id }, select: { trustee: true }, orderBy: { trustee: "asc" } });
    return rows.map((r) => r.trustee);
  }

  private view(row: BoxElection, submitted: number[]) {
    const { election, key } = this.knownOf(row);
    return {
      election,
      status: statusOf(row),
      opensAt: row.opensAt.toISOString(),
      closesAt: row.closesAt.toISOString(),
      head: { count: row.count, chainHash: row.headHash },
      // held: 개표 기준 확인을 기다리며 복호화를 받지 않는 중 (그럴 때만 싣는다)
      // required: 개표에 필요한 조각 수. 전원 방식은 위원 수, 문턱 방식은 t 이고 그때는 위원 수(trustees)를 함께 싣는다
      decryptions: { submitted, required: key.t, ...(key.mode === "threshold" ? { trustees: key.n } : {}), ...(row.decryptionHold ? { held: true } : {}) },
    };
  }

  // ── 내부 호출 (gpyo-api) ──

  /**
   * 내부 호출 하나를 선거 행을 잠근 트랜잭션에서 처리한다. `seq` 는 서명에 들어 있던 선거별 순번이다 (예전 형식의 요청이면 null).
   * 순번은 앞서 받은 어떤 요청보다도 커야 한다. 그래서 가로챈 요청을 다시 보내도(일정 되돌리기 등) 받지 않는다.
   * 순번이 맞았지만 다른 규칙으로 거절한 요청도 순번은 쓴 것으로 적는다: 거절된 요청을 조건이 바뀐 뒤 다시 보낼 수 없다.
   */
  private async internal<T>(id: string, seq: bigint | null, work: (tx: Tx, cur: BoxElection | null) => Promise<T>): Promise<T> {
    let spent = false;
    try {
      return await this.db.$transaction(async (tx) => {
        const cur = await this.lock(tx, id);
        if (cur) {
          // 새 형식의 요청을 한 번이라도 받은 선거는 예전 형식으로 돌아가지 않는다.
          if (seq === null ? cur.internalSeq > 0n : seq <= cur.internalSeq) throw seq === null ? badSignature() : staleSequence(cur.internalSeq);
          spent = seq !== null;
        }
        const out = await work(tx, cur);
        if (seq !== null) await tx.boxElection.update({ where: { id }, data: { internalSeq: seq } });
        return out;
      }, TX);
    } catch (err) {
      if (spent && seq !== null && err instanceof ApiError) {
        await this.db.boxElection.updateMany({ where: { id, internalSeq: { lt: seq } }, data: { internalSeq: seq } });
      }
      throw err;
    }
  }

  async register(id: string, body: unknown, seq: bigint | null = null) {
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const election = normalizeElection(b.election, id);
    const opensAt = parseTime(b.opensAt), closesAt = parseTime(b.closesAt);
    if (!(opensAt < closesAt)) throw badRequest("closesAt 은 opensAt 보다 뒤여야 합니다.");
    return this.internal(id, seq, async (tx, cur) => {
      if (!cur) {
        requireSoundIssuerKey(election);
        if (election.allowRevote && !revoteEnabled()) throw revoteUnsupported();
        // 복호화 보류는 처음 등록할 때만 정한다. 그 뒤에는 release 로만 풀린다.
        const row = await tx.boxElection.create({
          data: { id, election: json(election), opensAt, closesAt, headHash: genesisOf(election), decryptionHold: b.holdDecryptions === true },
        });
        return this.view(row, []);
      }
      if (cur.phase !== "ACTIVE") throw new ApiError(409, "ELECTION_FINISHED", "개표했거나 종결한 선거는 바꿀 수 없습니다.");
      const sameElection = JSON.stringify(this.electionOf(cur)) === JSON.stringify(election);
      const sameOpens = cur.opensAt.getTime() === opensAt.getTime();
      const sameCloses = cur.closesAt.getTime() === closesAt.getTime();
      const submitted = await this.submitted(id, tx);
      if (sameElection && sameOpens && sameCloses) return this.view(cur, submitted);
      if (cur.count > 0 && !(sameElection && sameOpens)) {
        throw new ApiError(409, "ELECTION_LOCKED", "표가 들어온 뒤에는 마감 시각만 바꿀 수 있습니다.");
      }
      if (submitted.length > 0) throw new ApiError(409, "DECRYPTION_STARTED", "복호화 제출이 시작된 뒤에는 선거를 바꿀 수 없습니다.");
      // 이미 등록된 선거의 마감 시각 변경(조기 종료·연장)은 막지 않는다. 재투표를 켜는 쪽으로 선거 정보를 바꾸는 것만 막는다.
      if (!sameElection) requireSoundIssuerKey(election);
      if (!sameElection && election.allowRevote && !revoteEnabled()) throw revoteUnsupported();
      const row = await tx.boxElection.update({
        where: { id },
        // 선거 정보가 바뀌면 체인의 시작값도 다시 정한다 (문턱 방식에서는 키 생성 의식의 기록이 시작값에 들어간다). 이때 표는 아직 없다.
        data: {
          election: json(election), opensAt, closesAt, configVersion: sameElection ? cur.configVersion : cur.configVersion + 1,
          ...(sameElection ? {} : { headHash: genesisOf(election) }),
        },
      });
      return this.view(row, submitted);
    });
  }

  async seal(id: string, seq: bigint | null = null) {
    return this.internal(id, seq, async (tx, cur) => {
      if (!cur) throw notFound();
      if (cur.phase === "TALLIED") throw new ApiError(409, "ALREADY_TALLIED", "이미 개표한 선거입니다.");
      // 모자란 조각이 남아 있다가 나중에 채워지는 일이 없도록 지운다. 암호문(게시판)은 그대로 둔다.
      await tx.partialDecryption.deleteMany({ where: { electionId: id } });
      const row = cur.phase === "SEALED" ? cur : await tx.boxElection.update({ where: { id }, data: { phase: "SEALED" } });
      return this.view(row, []);
    });
  }

  /** 개표 기준을 충족했다는 gpyo-api 의 확인. 이때부터 부분 복호화를 받는다. 여러 번 불러도 된다. */
  async release(id: string, seq: bigint | null = null) {
    return this.internal(id, seq, async (tx, cur) => {
      if (!cur) throw notFound();
      const st = statusOf(cur);
      if (st === "SEALED") throw new ApiError(409, "SEALED", "미개표로 종결한 선거입니다. 복호화를 받지 않습니다.");
      if (st === "PENDING" || st === "OPEN") throw new ApiError(409, "NOT_CLOSED", "투표가 끝난 뒤에만 복호화를 열 수 있습니다.");
      const row = cur.decryptionHold ? await tx.boxElection.update({ where: { id }, data: { decryptionHold: false } }) : cur;
      return this.view(row, await this.submitted(id, tx));
    });
  }

  // ── 공개 ──

  async get(id: string) {
    return this.view(await this.row(id), await this.submitted(id));
  }

  async submitBallot(id: string, body: unknown): Promise<{ accepted: { receipt: string; revision: number; chainHash: string }; resent: boolean }> {
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const { token, signature, ballot } = b;
    if (!isToken(token) || !isHex(signature, 2048) || typeof ballot !== "string" || ballot.length > MAX_BALLOT_CHARS) throw badRequest();

    // 잠금 밖에서: 시간, 투표권 서명, 표의 증명
    const pre = await this.row(id);
    const st = statusOf(pre);
    if (st !== "OPEN") throw notOpen(st);
    const { election: e, h } = this.knownOf(pre);
    if (!checkToken(e, token, signature)) throw new ApiError(403, "BAD_TOKEN", "투표권 서명이 올바르지 않습니다.");
    const badBallot = () => new ApiError(400, "BAD_BALLOT", "표의 형식이나 증명이 올바르지 않습니다.");
    // 표의 길이는 칸 수로 정해진다. 길이가 다르면 증명을 볼 것도 없다.
    if (ballot.length !== ballotChars(e)) throw badBallot();
    const receipt = receiptOf(ballot);

    // 증명 검증(칸마다 수 ms)보다 먼저, 값싼 조회로 걸러 낸다. 투표권과 서명은 한 번 쓰이면 게시판에 공개되므로,
    // 이 순서가 아니면 누구나 공개된 값을 다시 보내 요청마다 증명 전체를 검증하게 만들 수 있다.
    const mine = await this.db.ballotEntry.findMany({
      where: { electionId: id, token }, orderBy: { revision: "desc" }, select: { revision: true, receipt: true, chainHash: true },
    });
    // 이미 기록된 표를 그대로 다시 보낸 경우: 새로 적지 않고 그 기록의 접수 내용을 다시 알려 준다 (응답을 못 받은 유권자의 재전송)
    const same = mine.find((en) => en.receipt === receipt);
    if (same) return { accepted: { receipt, revision: same.revision, chainHash: same.chainHash }, resent: true };
    this.requireRoom(e, mine.length);

    try {
      checkBallot(e, h, token, ballot);
    } catch {
      throw badBallot();
    }

    // 잠금 안에서: revision 규칙과 체인에 덧붙이기
    try {
      return await this.db.$transaction(async (tx) => {
        const cur = await this.lock(tx, id);
        if (!cur) throw notFound();
        if (cur.configVersion !== pre.configVersion) throw changed();
        const now = statusOf(cur);
        if (now !== "OPEN") throw notOpen(now);
        // 잠금 밖에서 본 것을 잠금 안에서 다시 본다: 같은 표가 동시에 두 번 들어와도 한 번만 적는다.
        const prior = await tx.ballotEntry.findMany({
          where: { electionId: id, token }, orderBy: { revision: "desc" }, select: { revision: true, receipt: true, chainHash: true },
        });
        const dup = prior.find((en) => en.receipt === receipt);
        if (dup) return { accepted: { receipt, revision: dup.revision, chainHash: dup.chainHash }, resent: true };
        this.requireRoom(e, prior.length);
        const revision = prior.length ? prior[0].revision + 1 : 0;
        const chainHash = chainNext(cur.headHash, token, revision, receipt);
        await tx.ballotEntry.create({
          data: { electionId: id, index: cur.count, token, signature, revision, ballot, receipt, prevHash: cur.headHash, chainHash },
        });
        await tx.boxElection.update({ where: { id }, data: { count: cur.count + 1, headHash: chainHash } });
        return { accepted: { receipt, revision, chainHash }, resent: false };
      }, TX);
    } catch (err) {
      if (err instanceof prismaPkg.Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw changed();
      throw err;
    }
  }

  /** 이 투표권으로 표를 하나 더 낼 수 있는지. `used` 는 이 투표권으로 이미 기록된 표의 수다. */
  private requireRoom(e: ElectionJson, used: number): void {
    if (used === 0) return;
    if (!e.allowRevote) throw tokenUsed();
    // 예전에 재투표를 켜고 등록한 선거: 첫 표만 받는다. 공개된 투표권으로 남의 표를 덮어쓰는 길을 닫는다.
    if (!revoteEnabled()) throw revoteDisabled();
    if (used >= maxRevisions()) throw revisionLimit();
  }

  /**
   * 검증 코드로 기록을 찾는다. 기록이 있다는 것만으로는 그 표가 집계된다는 뜻이 아니다: 같은 투표권으로 그 뒤에 다른 표가 기록됐으면
   * (재투표) 마지막 표만 집계된다. 그래서 그 기록의 revision 과, 뒤의 표로 대체됐는지(superseded)를 함께 알려 준다.
   * 모두 공개 게시판에서 누구나 계산할 수 있는 값이고, 투표권이나 대체한 표의 검증 코드는 싣지 않는다.
   */
  async receipt(id: string, receipt: string): Promise<{ found: false } | { found: true; index: number; revision: number; superseded: boolean }> {
    await this.row(id);
    if (typeof receipt !== "string" || !/^[0-9a-f]{64}$/.test(receipt)) return { found: false };
    const en = await this.db.ballotEntry.findFirst({
      where: { electionId: id, receipt }, orderBy: { index: "asc" }, select: { index: true, revision: true, token: true },
    });
    if (!en) return { found: false };
    // 집계되는 것은 그 투표권의 마지막 revision 이다. 그 표의 검증 코드가 이것과 다르면 대체된 것이다.
    const last = await this.db.ballotEntry.findFirst({ where: { electionId: id, token: en.token }, orderBy: { revision: "desc" }, select: { receipt: true } });
    return { found: true, index: en.index, revision: en.revision, superseded: last !== null && last.receipt !== receipt };
  }

  private async snapshot(id: string, client: Tx | PrismaService = this.db) {
    const row = await client.boxElection.findUnique({
      where: { id },
      include: {
        entries: { orderBy: { index: "asc" }, select: { token: true, signature: true, revision: true, ballot: true, receipt: true, chainHash: true } },
      },
    });
    if (!row) throw notFound();
    const { entries, ...rest } = row;
    const board: BoardJson = { format: "gpyo-board/v1", election: this.electionOf(rest), entries, tally: (rest.tally as TallyJson | null) ?? null };
    return { row: rest, board };
  }

  async board(id: string): Promise<BoardJson> {
    // 기록과 머리 값이 어긋나지 않게 한 트랜잭션(같은 스냅숏)에서 읽는다.
    return (await this.db.$transaction((tx) => this.snapshot(id, tx), { ...TX, isolationLevel: "RepeatableRead" })).board;
  }

  /**
   * 게시판을 `from` 번째 기록부터 한 쪽만 준다. 표가 많으면 게시판 전체가 한 응답에 들어가지 않기 때문이다.
   * 표의 길이는 선거 설정으로 정해지므로 한 쪽에 싣는 기록 수도 미리 정해진다. `page.next` 가 null 이 될 때까지 이어 받는다.
   * 게시판은 덧붙이기만 하므로 이어 받는 사이에 표가 들어와도 앞쪽은 바뀌지 않는다. 받은 쪽은 체인으로 이어 붙인 결과를 확인한다.
   */
  async boardPage(id: string, from: number): Promise<BoardJson & { page: { from: number; next: number | null; count: number; chainHash: string } }> {
    return this.db.$transaction(async (tx) => {
      const row = await tx.boxElection.findUnique({ where: { id } });
      if (!row) throw notFound();
      const election = this.electionOf(row), tally = (row.tally as TallyJson | null) ?? null;
      const room = pageChars() - (tally ? JSON.stringify(tally).length : 0);
      const take = Math.max(1, Math.floor(room / (ballotChars(election) + ENTRY_OVERHEAD)));
      const entries = await tx.ballotEntry.findMany({
        where: { electionId: id, index: { gte: from } }, orderBy: { index: "asc" }, take,
        select: { token: true, signature: true, revision: true, ballot: true, receipt: true, chainHash: true },
      });
      const next = from + entries.length < row.count ? from + entries.length : null;
      return { format: "gpyo-board/v1" as const, election, entries, tally, page: { from, next, count: row.count, chainHash: row.headHash } };
    }, { ...TX, isolationLevel: "RepeatableRead" });
  }

  async aggregate(id: string): Promise<{ count: number; chainHash: string }> {
    const row = await this.row(id);
    const st = statusOf(row);
    if (st === "PENDING" || st === "OPEN") throw new ApiError(409, "NOT_CLOSED", "투표가 끝난 뒤에만 볼 수 있습니다.");
    return { count: row.count, chainHash: row.headHash };
  }

  async submitDecryption(id: string, body: unknown) {
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const trustee = b.trustee;
    // 값싼 검사를 먼저 한다: 선거 행 하나와 낸 위원의 번호만 읽고, 상태·보류·위원 번호·조각의 모양·중복을 본다.
    // 게시판 전체를 읽고 표를 합치는 일은 이 검사를 모두 지난 요청에만 한다 (이 경로에는 인증이 없다).
    const pre = await this.row(id);
    // required: 전원 방식은 위원 전원(n), 문턱 방식은 아무 t 명
    const { election: e, key: { mode, n, t: required } } = this.knownOf(pre);
    this.requireDecryptable(pre);
    if (typeof trustee !== "number" || !Number.isInteger(trustee) || trustee < 0 || trustee >= n) throw badRequest("개표 위원 번호가 올바르지 않습니다.");
    const shares = parseShares(e, b.shares);
    const already = () => new ApiError(409, "ALREADY_SUBMITTED", "이미 부분 복호화를 제출한 위원입니다.");
    const had = await this.submitted(id);
    if (had.includes(trustee)) {
      // 필요한 수의 조각이 모였는데 결과가 없다면 결과를 만들던 요청이 도중에 끊긴 것이다 (시간 제한, 인스턴스 종료).
      // 그때는 이미 낸 위원이 다시 보낸 요청으로 결과를 만든다. 조각은 저장된 것을 쓰고, 이 요청에 실린 조각은 쓰지 않는다.
      if (had.length >= required && (await this.finalizeOnce(id))) return { status: "TALLIED" as BoxStatus, submitted: had, required, ...(mode === "threshold" ? { trustees: n } : {}) };
      throw already();
    }
    const badProof = () => new ApiError(400, "BAD_PROOF", "부분 복호화의 증명이 올바르지 않습니다.");

    // 증명이 곧 인증이다: 위원의 공개키(문턱 방식은 키 생성 기록에서 나온 그 위원의 검증 키)로, 지금 게시판의 합친 암호문에 대한 조각인지 확인한다.
    const sum = await this.aggregateOf(pre, e);
    if (!this.verifyShares(e, sum, trustee, shares)) throw badProof();
    const others = new Map((await this.db.partialDecryption.findMany({ where: { electionId: id } })).map((d) => [d.trustee, d.shares as unknown as ShareJson[][]]));
    if (others.has(trustee)) throw already();
    let tally: TallyJson | null = null;
    if (others.size >= required - 1) {
      // 이 조각으로 필요한 수가 차면 결과를 만든다. 실리는 조각은 모두 다시 검증된다.
      try {
        tally = this.tally(e, sum, new Map(others).set(trustee, shares));
      } catch {
        throw badProof();
      }
    }

    let submitted: number[];
    try {
      submitted = await this.db.$transaction(async (tx) => {
        const cur = await this.lock(tx, id);
        if (!cur) throw notFound();
        this.requireDecryptable(cur);
        if (cur.count !== pre.count || cur.headHash !== pre.headHash || cur.configVersion !== pre.configVersion) throw changed();
        const before = await this.submitted(id, tx);
        if (before.includes(trustee)) throw already();
        await tx.partialDecryption.create({ data: { electionId: id, trustee, shares: json(shares) } });
        // 밖에서 만든 결과는 그때 본 조각들과 지금 저장된 조각들이 같을 때만 쓴다.
        if (tally && before.length === others.size && before.every((x) => others.has(x))) {
          await tx.boxElection.update({ where: { id }, data: { tally: json(tally), phase: "TALLIED" } });
        } else tally = null;
        return [...before, trustee].sort((x, y) => x - y);
      }, TX);
    } catch (err) {
      if (err instanceof prismaPkg.Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw already();
      throw err;
    }
    // 두 위원이 동시에 마지막 조각을 낸 경우: 둘 다 저장만 했으므로 여기서 결과를 만든다.
    if (!tally && submitted.length >= required) await this.finalizeOnce(id);
    const row = await this.row(id);
    return { status: statusOf(row), submitted, required, ...(mode === "threshold" ? { trustees: n } : {}) };
  }

  private requireDecryptable(row: Pick<BoxElection, "phase" | "opensAt" | "closesAt" | "decryptionHold">) {
    const st = statusOf(row);
    if (st === "SEALED") throw new ApiError(409, "SEALED", "미개표로 종결한 선거입니다. 복호화를 받지 않습니다.");
    if (st === "TALLIED") throw new ApiError(409, "ALREADY_TALLIED", "이미 개표한 선거입니다.");
    if (st !== "CLOSED") throw new ApiError(409, "NOT_CLOSED", "투표가 끝난 뒤에만 제출할 수 있습니다.");
    // 개표 기준에 못 미친 선거의 표는 열지 않는다. 기준 충족은 선거인 수를 아는 gpyo-api 가 확인한다.
    if (row.decryptionHold) throw new ApiError(409, "DECRYPTION_HELD", "개표 기준 확인을 기다리고 있습니다. 아직 복호화를 받지 않습니다.");
  }

  // 표는 받을 때 서명·증명을 모두 확인했으므로, 개표에서는 저장된 표를 그대로 합친다.
  // 게시판 전체를 다시 검증하지 않아 표 수에 비례하는 시간이 크게 줄어든다. (전체 재검증은 누구나 verifyBoard 로 한다)

  /**
   * 마감된 게시판의 합친 암호문. 표를 모두 읽어 다시 해석하는 데 표 수에 비례하는 시간이 들므로 머리마다 한 번만 계산해 기억한다.
   * 첫 조각이 들어온 뒤에는 게시판이 더 바뀌지 않으므로(재등록은 DECRYPTION_STARTED) 개표가 끝날 때까지 같은 값을 쓴다.
   * 읽는 사이에 게시판이 바뀌었으면(조각이 들어오기 전의 연장) BOARD_CHANGED 로 물린다.
   */
  private async aggregateOf(row: Pick<BoxElection, "id" | "configVersion" | "count" | "headHash">, e: ElectionJson): Promise<Aggregate> {
    const k = `${row.id}#${row.configVersion}#${row.count}#${row.headHash}`;
    const hit = this.aggregates.get(k);
    if (hit) return remember(this.aggregates, k, hit, AGGREGATES_MAX);
    const entries = await this.db.$transaction(async (tx) => {
      const cur = await tx.boxElection.findUnique({ where: { id: row.id }, select: { configVersion: true, count: true, headHash: true } });
      if (!cur) throw notFound();
      if (cur.count !== row.count || cur.headHash !== row.headHash || cur.configVersion !== row.configVersion) throw changed();
      return tx.ballotEntry.findMany({ where: { electionId: row.id }, orderBy: { index: "asc" }, select: { token: true, revision: true, ballot: true } });
    }, { ...TX, isolationLevel: "RepeatableRead" });
    return remember(this.aggregates, k, aggregateTrusted(e, entries), AGGREGATES_MAX);
  }

  /** 위원 한 명의 조각이 합친 암호문에 대한 올바른 부분 복호화인지 (PROTOCOL.md 5절) */
  private verifyShares(e: ElectionJson, sum: Aggregate, trustee: number, shares: ShareJson[][]): boolean {
    try {
      checkTrusteeShares(e, sum.agg, trustee, shares);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 모인 조각(위원 번호 → [문항][칸])으로 결과를 만든다. 증명이 하나라도 틀리면 예외.
   * 전원 방식: 위원 전원의 조각을 번호 순서로 놓는다. 문턱 방식: 낸 위원의 번호를 오름차순으로 `trustees` 에 적고 조각도 그 순서로 놓는다
   * (t 명보다 많이 모였으면 모두 싣고, 실린 조각은 모두 검증한다. PROTOCOL.md 9.6절).
   */
  private tally(e: ElectionJson, { agg, counted }: Aggregate, parts: Map<number, ShareJson[][]>): TallyJson {
    const { mode, n } = keyMode(e);
    const who = [...parts.keys()].sort((x, y) => x - y);
    if (mode === "all" && who.length !== n) throw new Error("조각 수");
    const decryptions = e.contests.map((c, k) => Array.from({ length: contestShape(c).cells }, (_, o) => who.map((j) => parts.get(j)![k][o])));
    if (mode === "all") return { decryptions, counts: tallyFromAggregate(e, agg, decryptions, counted) };
    return { trustees: who, decryptions, counts: tallyFromAggregate(e, agg, decryptions, counted, who) };
  }

  /**
   * 같은 선거의 결과 만들기는 한 인스턴스에서 한 번에 하나만 돈다. 겹친 요청은 앞의 것이 끝난 뒤에 차례로 돌고,
   * 앞의 것이 결과를 만들었으면 다시 하지 않는다. (앞의 것이 "그사이 조각이 더 들어와" 물러났다면 뒤의 것이 만든다.)
   * 결과가 만들어졌으면 true.
   */
  private finalizeOnce(id: string): Promise<boolean> {
    const before = this.finalizing.get(id) ?? Promise.resolve(false);
    const p: Promise<boolean> = before.catch(() => false).then((done) => done || this.finalize(id)).finally(() => {
      if (this.finalizing.get(id) === p) this.finalizing.delete(id);
    });
    this.finalizing.set(id, p);
    return p;
  }

  /** 필요한 수의 조각이 모였는데 결과가 없으면 만든다. 이 호출이 결과를 만들었으면 true. 여러 번 불러도 된다. */
  private async finalize(id: string): Promise<boolean> {
    const pre = await this.row(id);
    const { election: e, key } = this.knownOf(pre);
    const parts = await this.db.partialDecryption.findMany({ where: { electionId: id }, orderBy: { trustee: "asc" } });
    const have = parts.map((d) => d.trustee);
    if (statusOf(pre) !== "CLOSED" || pre.decryptionHold || have.length < key.t) return false;
    const tally = this.tally(e, await this.aggregateOf(pre, e), new Map(parts.map((d) => [d.trustee, d.shares as unknown as ShareJson[][]])));
    return this.db.$transaction(async (tx) => {
      const cur = await this.lock(tx, id);
      if (!cur || statusOf(cur) !== "CLOSED" || cur.decryptionHold || cur.count !== pre.count || cur.headHash !== pre.headHash || cur.configVersion !== pre.configVersion) return false;
      // 그사이 조각이 더 들어왔으면 그 조각을 낸 쪽이 다시 만든다
      if ((await this.submitted(id, tx)).join() !== have.join()) return false;
      await tx.boxElection.update({ where: { id }, data: { tally: json(tally), phase: "TALLIED" } });
      return true;
    }, TX);
  }
}
