import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { availableProviders } from "./model-factory.js";

async function main() {
  const app = await NestFactory.create(AppModule);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);

  console.log(`Multi-LLM example on http://localhost:${port}
Providers with keys: ${availableProviders().join(", ") || "none (canned replies)"}

curl -s -X POST http://localhost:${port}/generate \\
  -H "Content-Type: application/json" \\
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "What is the meaning of life?" }] },
    "config": { "configurable": { "thread_id": "thread-1", "provider": "anthropic", "graphSettings": { "graphType": "global.multi-llm" } } }
  }'
`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
