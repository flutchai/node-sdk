# @flutchai/flutch-sdk examples

Each example is a standalone Nest app on the published SDK. None needs Redis, Docker or a database: thread state is kept in memory.

```bash
cd examples/02-chat-agent
npm install
cp .env.example .env   # optional: add OPENAI_API_KEY
npm start
```

Without an API key the model calls answer with a canned reply, so every example starts and answers before you add a key. `npm start` prints a ready `curl` for the example.

| #   | Example                           | Graph type         | Shows                                    |
| --- | --------------------------------- | ------------------ | ---------------------------------------- |
| 01  | [Basic graph](./01-basic-graph)   | `global.basic`     | The smallest graph, no model             |
| 02  | [Chat agent](./02-chat-agent)     | `global.chat`      | Chat with history kept per `thread_id`   |
| 03  | [RAG agent](./03-rag-agent)       | `global.rag`       | Retrieve, then answer from the context   |
| 04  | [Tool calling](./04-tool-calling) | `global.tools`     | Agent loop with tools                    |
| 06  | [Streaming](./06-streaming)       | `global.streaming` | Token streaming over SSE                 |
| 07  | [Multi-LLM](./07-multi-llm)       | `global.multi-llm` | OpenAI, Anthropic or Mistral per request |
| 08  | [MCP tools](./08-mcp-tools)       | `global.mcp-tools` | Tools shaped like MCP tools (mocked)     |

Every example has the same three files in `src/`: `graph.builder.ts` (the LangGraph graph in a Nest provider), `app.module.ts` (`UniversalGraphModule.forRoot` with the graph's versions) and `main.ts` (starts Nest).

A request names the graph in `config.configurable.graphSettings.graphType`:

```bash
curl -s -X POST http://localhost:3000/generate \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "Hello" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.chat" } } }
  }'
```

`POST /stream` takes the same body and answers with Server-Sent Events.

CI installs each example against the SDK packed from the branch and checks `/health`, `/generate` and `/stream` (`scripts/smoke-example.sh`).
