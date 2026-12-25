// Vercel 서버리스 함수 진입점. 모든 경로를 vercel.json 의 rewrites 로 이 함수에 보낸다.
// 로컬 실행은 src/main.ts 를 쓴다.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp } from "../src/app.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let ready: Promise<Handler> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  ready ??= createApp().then(async (app) => {
    await app.init();
    return app.getHttpAdapter().getInstance() as Handler;
  });
  (await ready)(req, res);
}
