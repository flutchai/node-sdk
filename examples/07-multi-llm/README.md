# 07 · Multi-LLM

One graph, several providers: the request picks one with `config.configurable.provider` (`openai`, `anthropic` or `mistral`; `openai` by default). Any `config.configurable` key reaches the graph's nodes as is.

- A provider without its key answers with a canned reply
- Keys: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `MISTRAL_API_KEY`

## Run

```bash
npm install
cp .env.example .env
npm start
```

Optional: any of OPENAI_API_KEY, ANTHROPIC_API_KEY, MISTRAL_API_KEY in `.env`. Without it the model answers with a canned reply.

## Call it

```bash
curl -s -X POST http://localhost:3000/generate \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "What is the meaning of life?" }] },
    "config": { "configurable": { "thread_id": "thread-1", "provider": "anthropic", "graphSettings": { "graphType": "global.multi-llm" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /stream` with the same body.
