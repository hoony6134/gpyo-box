import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from "@nestjs/common";
import type { Response } from "express";

/** 규약의 오류 본문 `{ code, message }` 를 만드는 예외 */
export class ApiError extends HttpException {
  /** headers: 오류 응답에 함께 실을 헤더 (요청에서 온 값을 넣지 않는다) */
  constructor(status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) {
    super({ code, message }, status);
  }
}

export const badRequest = (message = "요청 형식이 올바르지 않습니다.") => new ApiError(400, "BAD_REQUEST", message);

const GENERIC: Record<number, [string, string]> = {
  400: ["BAD_REQUEST", "요청 형식이 올바르지 않습니다."],
  404: ["NOT_FOUND", "찾을 수 없습니다."],
  405: ["METHOD_NOT_ALLOWED", "허용되지 않는 메서드입니다."],
  413: ["PAYLOAD_TOO_LARGE", "요청 본문이 너무 큽니다."],
  415: ["UNSUPPORTED_MEDIA_TYPE", "본문은 JSON 이어야 합니다."],
};

/**
 * 모든 오류를 `{ code, message }` 로 바꾼다.
 * 서버 오류는 종류(클래스 이름과 Prisma 오류 코드)만 표준 오류에 적는다.
 * 요청의 주소·헤더·본문·시각은 적지 않는다. 오류 메시지에도 요청 값이 섞일 수 있어 적지 않는다.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    if (err instanceof ApiError) {
      for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
      res.status(err.getStatus()).json({ code: err.code, message: err.message });
      return;
    }
    if (err instanceof HttpException) {
      const status = err.getStatus();
      const [code, message] = GENERIC[status] ?? (status < 500 ? ["REQUEST_REJECTED", "요청을 처리할 수 없습니다."] : ["INTERNAL", "서버 오류가 발생했습니다."]);
      res.status(status).json({ code, message });
      return;
    }
    const name = err instanceof Error ? err.constructor.name : typeof err;
    const prismaCode = typeof (err as { code?: unknown })?.code === "string" ? ` ${(err as { code: string }).code}` : "";
    // eslint-disable-next-line no-console
    console.error(`gpyo-box: 처리하지 못한 오류 (${name}${prismaCode})`);
    res.status(500).json({ code: "INTERNAL", message: "서버 오류가 발생했습니다." });
  }
}
