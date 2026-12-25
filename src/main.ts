import { createApp } from "./app.js";

const app = await createApp();
await app.listen(Number(process.env.PORT ?? 3002));
