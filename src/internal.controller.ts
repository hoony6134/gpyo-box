import { Body, Controller, HttpCode, Param, Post, Put, UseGuards } from "@nestjs/common";
import { ElectionsService } from "./elections.service.js";
import { badRequest } from "./errors.js";
import { InternalGuard } from "./internal.guard.js";
import { isElectionId } from "./validate.js";

const id = (v: string) => {
  if (!isElectionId(v)) throw badRequest("선거 id 에 쓸 수 없는 글자가 있습니다.");
  return v;
};

/** gpyo-api 만 부르는 경로. 모든 요청은 Ed25519 서명으로 확인한다. */
@Controller("internal/elections/:id")
@UseGuards(InternalGuard)
export class InternalController {
  constructor(private readonly elections: ElectionsService) {}

  @Put()
  register(@Param("id") eid: string, @Body() body: unknown) {
    return this.elections.register(id(eid), body);
  }

  @Post("release")
  @HttpCode(200)
  release(@Param("id") eid: string) {
    return this.elections.release(id(eid));
  }

  @Post("seal")
  @HttpCode(200)
  seal(@Param("id") eid: string) {
    return this.elections.seal(id(eid));
  }
}
