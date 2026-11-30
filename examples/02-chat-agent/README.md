# 02 · Chat agent

A chat agent: one model node over the message history. The history is kept per `thread_id` in the SDK's checkpointer (in memory here), so a second request with the same `thread_id` continues the conversation.

- The checkpointer injected with `@Inject("CHECKPOINTER")` and passed to `compile()`
- Postgres or MongoDB instead of memory: `forRoot({ postgres: { connectionString } })` or `forRoot({ mongodb: { uri } })`

## Run

```bash
npm install
cp .env.example .env
npm start
```

Optional: OPENAI_API_KEY in `.env`. Without it the model answers with a canned reply.

## Call it

```bash
curl -s -X POST http://localhost:3000/generate \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "Hello! What can you help me with?" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.chat" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /stream` with the same body.
