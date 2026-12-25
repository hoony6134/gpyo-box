// Vercel 서버리스 함수용 진입점. 인스턴스가 살아 있는 동안 앱을 한 번만 만든다. 로컬 실행은 main.ts 를 쓴다.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp } from "./app.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let ready: Promise<Handler> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  ready ??= createApp().then(async (app) => {
    await app.init();
    return app.getHttpAdapter().getInstance() as Handler;
  });
  (await ready)(req, res);
}
