import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
import { ApiExceptionFilter } from "./errors.js";

/**
 * 앱을 만든다. 기록을 남기지 않기 위한 설정이 여기 모여 있다.
 * - logger: false — Nest 의 로그를 끈다. 요청 로그 미들웨어(morgan 등)는 넣지 않는다.
 * - trust proxy 를 켜지 않는다 — X-Forwarded-For 를 해석하지 않으며, 코드 어디에서도 주소·User-Agent 를 읽지 않는다.
 * - 쿠키·세션 미들웨어가 없고, CORS 는 credentials 없이 WEB_ORIGIN 만 허용한다.
 */
export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false, rawBody: true });
  app.disable("x-powered-by");
  app.disable("etag");
  app.set("trust proxy", false);
  app.useBodyParser("json", { limit: "512kb" });
  app.enableCors({
    origin: process.env.WEB_ORIGIN || false,
    credentials: false,
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type"],
    maxAge: 600,
  });
  app.useGlobalFilters(new ApiExceptionFilter());
  return app;
}
