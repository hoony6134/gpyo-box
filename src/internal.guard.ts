import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { Request } from "express";
import { ApiError } from "./errors.js";

const HEX = /^[0-9a-f]+$/i;
const EMPTY = Buffer.alloc(0);

/** 서명 대상: `<메서드> <경로>\n<본문 그대로>` */
export const signedMessage = (method: string, path: string, rawBody: Uint8Array = EMPTY): Uint8Array =>
  Buffer.concat([Buffer.from(`${method.toUpperCase()} ${path}\n`, "utf8"), rawBody]);

/** gpyo-api 가 보낸 요청인지 Ed25519 서명(`X-Gpyo-Signature`)으로 확인한다. */
@Injectable()
export class InternalGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request & { rawBody?: Buffer }>();
    const key = process.env.API_VERIFY_KEY ?? "";
    const sig = req.headers["x-gpyo-signature"];
    const denied = new ApiError(401, "BAD_SIGNATURE", "요청 서명이 올바르지 않습니다.");
    if (!HEX.test(key) || key.length !== 64) throw new ApiError(503, "NOT_CONFIGURED", "서명 검증 키가 설정되지 않았습니다.");
    if (typeof sig !== "string" || !HEX.test(sig) || sig.length !== 128) throw denied;
    const path = req.originalUrl.split("?")[0];
    try {
      if (ed25519.verify(Buffer.from(sig, "hex"), signedMessage(req.method, path, req.rawBody), Buffer.from(key, "hex"))) return true;
    } catch {
      // 형식이 틀린 서명·키는 거부로 처리한다
    }
    throw denied;
  }
}
