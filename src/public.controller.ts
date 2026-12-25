import { Body, Controller, Get, Header, HttpCode, Param, Post } from "@nestjs/common";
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

  @Post("ballots")
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  ballot(@Param("id") eid: string, @Body() body: unknown) {
    return this.elections.submitBallot(id(eid), body);
  }

  @Get("receipts/:receipt")
  @Header("Cache-Control", "no-store")
  receipt(@Param("id") eid: string, @Param("receipt") receipt: string) {
    return this.elections.receipt(id(eid), receipt);
  }

  @Get("board")
  board(@Param("id") eid: string) {
    return this.elections.board(id(eid));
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
