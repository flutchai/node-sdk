import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";

async function main() {
  const app = await NestFactory.create(AppModule);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);

  console.log(`RAG agent on http://localhost:${port}

curl -s -X POST http://localhost:${port}/generate \\
  -H "Content-Type: application/json" \\
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "What does the SDK do with a checkpointer?" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.rag" } } }
  }'
`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
