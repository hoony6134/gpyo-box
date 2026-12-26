import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { ElectionsService } from "./elections.service.js";
import { ApiError } from "./errors.js";
import { isElectionId } from "./validate.js";

const id = (v: string) => {
  if (!isElectionId(v)) throw new ApiError(404, "ELECTION_NOT_FOUND", "선거를 찾을 수 없습니다.");
  return v;
};

/** 공개 경로. 세션·쿠키·인증이 없고, 요청자의 주소나 헤더를 읽지 않는다. */
@Controller("v1/elections/:id")
export class PublicController {
  constructor(private readonly elections: ElectionsService) {}

  @Get()
  get(@Param("id") eid: string) {
    return this.elections.get(id(eid));
  }

  /** 새로 기록하면 201. 이미 기록된 표를 그대로 다시 보낸 것이면 새로 적지 않고 그 기록의 접수 내용을 200 으로 다시 준다. */
  @Post("ballots")
  @Header("Cache-Control", "no-store")
  async ballot(@Param("id") eid: string, @Body() body: unknown, @Res() res: Response) {
    const { accepted, resent } = await this.elections.submitBallot(id(eid), body);
    res.status(resent ? 200 : 201).json(accepted);
  }

  @Get("receipts/:receipt")
  @Header("Cache-Control", "no-store")
  receipt(@Param("id") eid: string, @Param("receipt") receipt: string) {
    return this.elections.receipt(id(eid), receipt);
  }

  /** `?from=N` 을 붙이면 N 번째 기록부터 한 쪽만 준다 (`page.next` 로 이어 받는다). 없으면 전체를 한 번에 준다. */
  @Get("board")
  board(@Param("id") eid: string, @Query("from") from?: string) {
    if (from === undefined) return this.elections.board(id(eid));
    if (!/^\d{1,9}$/.test(from)) throw new ApiError(400, "BAD_REQUEST", "from 은 0 이상의 정수여야 합니다.");
    return this.elections.boardPage(id(eid), Number(from));
  }

  @Get("aggregate")
  aggregate(@Param("id") eid: string) {
    return this.elections.aggregate(id(eid));
  }

  @Post("decryptions")
  @HttpCode(201)
  decryption(@Param("id") eid: string, @Body() body: unknown) {
    return this.elections.submitDecryption(id(eid), body);
  }
}
