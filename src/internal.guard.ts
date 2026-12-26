import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { Request } from "express";
import { ApiError, badRequest } from "./errors.js";

const HEX = /^[0-9a-f]+$/i;
const TIMESTAMP = /^[1-9][0-9]{12,13}$/; // 유닉스 시각, 밀리초
const SEQ = /^[1-9][0-9]{0,15}$/;
const AUDIENCE = /^[A-Za-z0-9._~:/-]{1,200}$/;
const EMPTY = Buffer.alloc(0);
/** 보낸 시각과 받는 시각의 차이로 허용하는 값 (밀리초). INTERNAL_MAX_SKEW_MS 로 바꾼다. */
const MAX_SKEW_MS = 300_000;
const maxSkew = () => {
  const n = Number(process.env.INTERNAL_MAX_SKEW_MS);
  return Number.isInteger(n) && n > 0 ? n : MAX_SKEW_MS;
};

/** 예전 서명 대상(v1): `<메서드> <경로>\n<본문 그대로>`. 같은 요청은 언제나 같은 서명이라 다시 보낼 수 있다. INTERNAL_SIG_LEGACY=1 일 때만 받는다. */
export const signedMessage = (method: string, path: string, rawBody: Uint8Array = EMPTY): Uint8Array =>
  Buffer.concat([Buffer.from(`${method.toUpperCase()} ${path}\n`, "utf8"), rawBody]);

/**
 * 서명 대상(v2): `gpyo-internal/v2\n<받는 투표함>\n<메서드> <경로>\n<보낸 시각>\n<순번>\n<본문 그대로>`.
 * 받는 투표함(BOX_ID)이 들어가 다른 투표함에 보낸 요청을 여기서 쓸 수 없고, 시각과 선거별 순번이 들어가 한 번 본 요청을 다시 보낼 수 없다.
 */
export const signedMessageV2 = (audience: string, method: string, path: string, timestamp: string, seq: string, rawBody: Uint8Array = EMPTY): Uint8Array =>
  Buffer.concat([Buffer.from(`gpyo-internal/v2\n${audience}\n${method.toUpperCase()} ${path}\n${timestamp}\n${seq}\n`, "utf8"), rawBody]);

/** 확인을 마친 내부 호출. seq 는 그 선거에 대한 순번이고, 예전 형식(v1)의 요청이면 null 이다. 순번이 앞선 요청보다 큰지는 선거 행을 잠근 뒤에 본다. */
export type InternalCall = { seq: bigint | null };
export type InternalRequest = Request & { rawBody?: Buffer; internalCall?: InternalCall };

/** gpyo-api 가 보낸 요청인지 Ed25519 서명(`X-Gpyo-Signature`)으로 확인한다. */
@Injectable()
export class InternalGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<InternalRequest>();
    const key = process.env.API_VERIFY_KEY ?? "";
    const sig = req.headers["x-gpyo-signature"], timestamp = req.headers["x-gpyo-timestamp"], seq = req.headers["x-gpyo-seq"];
    const denied = new ApiError(401, "BAD_SIGNATURE", "요청 서명이 올바르지 않습니다.");
    const notConfigured = (what: string) => new ApiError(503, "NOT_CONFIGURED", `${what} 설정되지 않았습니다.`);
    if (!HEX.test(key) || key.length !== 64) throw notConfigured("서명 검증 키가");
    if (typeof sig !== "string" || !HEX.test(sig) || sig.length !== 128) throw denied;
    // 쿼리 문자열은 서명 대상에 들어가지 않는다. 내부 경로는 쓰지 않으므로 아예 받지 않는다.
    if (req.originalUrl.includes("?")) throw badRequest("내부 경로에는 쿼리 문자열을 쓸 수 없습니다.");
    const path = req.originalUrl;
    const verify = (message: Uint8Array): boolean => {
      try {
        return ed25519.verify(Buffer.from(sig, "hex"), message, Buffer.from(key, "hex"));
      } catch {
        return false; // 형식이 틀린 서명·키는 거부로 처리한다
      }
    };

    if (timestamp === undefined && seq === undefined) {
      // 예전 형식: 옮겨 가는 동안에만 받는다. 새 형식의 요청을 한 번이라도 받은 선거에서는 받지 않는다 (선거 행을 잠근 뒤에 본다).
      if (process.env.INTERNAL_SIG_LEGACY !== "1" || !verify(signedMessage(req.method, path, req.rawBody))) throw denied;
      req.internalCall = { seq: null };
      return true;
    }
    if (typeof timestamp !== "string" || !TIMESTAMP.test(timestamp) || typeof seq !== "string" || !SEQ.test(seq) || !Number.isSafeInteger(Number(seq))) throw denied;
    const audience = process.env.BOX_ID ?? "";
    if (!AUDIENCE.test(audience)) throw notConfigured("투표함 식별자(BOX_ID)가");
    if (!verify(signedMessageV2(audience, req.method, path, timestamp, seq, req.rawBody))) throw denied;
    // 서명이 맞은 뒤에 시각을 본다: 틀린 서명에는 시계에 대해 아무것도 알려 주지 않는다.
    if (Math.abs(Date.now() - Number(timestamp)) > maxSkew()) throw new ApiError(401, "REQUEST_EXPIRED", "요청의 시각이 허용 범위를 벗어났습니다. 두 서비스의 시계를 확인해 주세요.");
    req.internalCall = { seq: BigInt(seq) };
    return true;
  }
}
