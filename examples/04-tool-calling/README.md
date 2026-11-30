# 04 · Tool calling

The agent loop: the model answers or asks for tools, `ToolNode` runs them, and the model sees the results. Tools: calculator, weather (mock data), current time.

- `bindTools` and `ToolNode` from LangGraph
- Without a key the canned reply calls no tool; with `OPENAI_API_KEY` ask "What is 42 \* 17?"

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
    "input": { "messages": [{ "role": "user", "content": "What is 42 * 17?" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.tools" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /stream` with the same body.
