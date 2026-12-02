# 01 · Basic graph

The smallest graph service: one node that answers with the user's message. No model, no keys.

- `AbstractGraphBuilder`: the graph is built in a Nest provider
- `UniversalGraphModule.forRoot({ versioning })`: the graph type and its versions
- `createStaticMessage`: a fixed answer that also goes to `/stream` clients

## Run

```bash
npm install
cp .env.example .env
npm start
```

No keys needed.

## Call it

```bash
curl -s -X POST http://localhost:3000/generate \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "Hello" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.basic" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /stream` with the same body.
