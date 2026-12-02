# 06 · Streaming

Token streaming. The graph has nothing streaming-specific: the SDK streams every chat model call made inside a node to `/stream` clients as Server-Sent Events. Without a key the canned reply streams character by character.

- `POST /stream` events: `stream_event` with `{"channel":"text","delta":{"type":"text_chunk","text":"..."}}`, then `final` with the same JSON as `/generate`
- `curl -N` shows events as they arrive

## Run

```bash
npm install
cp .env.example .env
npm start
```

Optional: OPENAI_API_KEY in `.env`. Without it the model answers with a canned reply.

## Call it

```bash
curl -s -N -X POST http://localhost:3000/stream \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "Tell me a short story about a robot learning to paint" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.streaming" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /generate` with the same body.
