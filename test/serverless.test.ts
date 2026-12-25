import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import handler from "../src/serverless.js";

// Vercel 에 올려 본 것은 아니다. 진입점이 요청을 앱으로 넘기는지만 본다.
it("서버리스 진입점이 요청을 처리한다", async () => {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const { port } = server.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}/v1/elections/no-such-election`);
    assert.equal(r.status, 404);
    assert.deepEqual(Object.keys((await r.json()) as object).sort(), ["code", "message"]);
  } finally {
    server.close();
  }
});
