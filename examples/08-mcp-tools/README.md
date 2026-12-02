# 08 · MCP tools

An agent with tools shaped like the ones an MCP server exposes (name, description, JSON schema). Here they answer locally with mock data; in your app the tool function calls the MCP server, for example through `@langchain/mcp-adapters`.

- The same agent loop as 04 over a list of tools you load at startup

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
    "input": { "messages": [{ "role": "user", "content": "Search for documents about authentication" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.mcp-tools" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /stream` with the same body.
