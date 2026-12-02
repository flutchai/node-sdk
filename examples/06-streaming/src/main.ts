import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";

async function main() {
  const app = await NestFactory.create(AppModule);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);

  console.log(`Streaming example on http://localhost:${port}

curl -s -N -X POST http://localhost:${port}/stream \\
  -H "Content-Type: application/json" \\
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "Tell me a short story about a robot learning to paint" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.streaming" } } }
  }'
`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
