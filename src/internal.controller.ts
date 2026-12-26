import { Body, Controller, HttpCode, Param, Post, Put, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { ElectionsService } from "./elections.service.js";
import { badRequest } from "./errors.js";
import { InternalGuard, type InternalRequest } from "./internal.guard.js";
import { isElectionId } from "./validate.js";

const id = (v: string) => {
  if (!isElectionId(v)) throw badRequest("선거 id 에 쓸 수 없는 글자가 있습니다.");
  return v;
};

/** 가드가 확인한 순번. 받아들인 순번은 응답 헤더로도 알려 준다. */
const seqOf = (req: InternalRequest, res: Response): bigint | null => {
  const seq = req.internalCall?.seq ?? null;
  if (seq !== null) res.setHeader("X-Gpyo-Seq", seq.toString());
  return seq;
};

/** gpyo-api 만 부르는 경로. 모든 요청은 Ed25519 서명으로 확인한다. */
@Controller("internal/elections/:id")
@UseGuards(InternalGuard)
export class InternalController {
  constructor(private readonly elections: ElectionsService) {}

  @Put()
  register(@Param("id") eid: string, @Body() body: unknown, @Req() req: InternalRequest, @Res({ passthrough: true }) res: Response) {
    return this.elections.register(id(eid), body, seqOf(req, res));
  }

  @Post("release")
  @HttpCode(200)
  release(@Param("id") eid: string, @Req() req: InternalRequest, @Res({ passthrough: true }) res: Response) {
    return this.elections.release(id(eid), seqOf(req, res));
  }

  @Post("seal")
  @HttpCode(200)
  seal(@Param("id") eid: string, @Req() req: InternalRequest, @Res({ passthrough: true }) res: Response) {
    return this.elections.seal(id(eid), seqOf(req, res));
  }
}
