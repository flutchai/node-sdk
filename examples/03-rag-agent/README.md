# 03 · RAG agent

Retrieve, then answer: a `retrieve` node picks documents by keyword overlap (a stand-in for a vector store, so no embeddings key is needed) and an `answer` node asks the model to answer from them.

- A multi-node graph with its own state channel (`documents`) next to `messages`
- Swap `retrieve()` for any LangChain retriever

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
    "input": { "messages": [{ "role": "user", "content": "What does the SDK do with a checkpointer?" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.rag" } } }
  }'
```

Also: `GET /health`, `GET /graph-types`, and `POST /stream` with the same body.
