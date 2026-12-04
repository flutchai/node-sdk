# @flutchai/flutch-sdk

LangGraph.js inside your NestJS: API and streaming without LangSmith Deployment. When your app needs to talk to customers, connect Flutch.

[![npm](https://img.shields.io/npm/v/@flutchai/flutch-sdk.svg)](https://www.npmjs.com/package/@flutchai/flutch-sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

You write a LangGraph.js graph in a Nest provider. The SDK serves it from your Nest app: REST and SSE endpoints, thread state in a checkpointer, graph versions and cancellation. No separate agent server, no Redis, no account.

## Run it with customers

Your graph runs on the SDK; Flutch connects it to Instagram DMs and comments, Telegram and web chat, keeps a contact card for every person and hands the chat to your team when a person is needed. Start from a ready graph with the [Quick Start](https://flutch.ai/docs/quick-start?utm_source=sdk-readme&utm_medium=readme&utm_content=quick-start) and a $5 starting credit, or run your own SDK service and connect it as a «Your own code» agent over a signed webhook: [guide](https://flutch.ai/docs/own-code-webhook?utm_source=sdk-readme&utm_medium=readme&utm_content=own-code-webhook).

## What works standalone

Everything below runs in your own process, with no Flutch account:

- **Graph as a Nest provider.** A builder extends `AbstractGraphBuilder` and is `@Injectable()`, so graph nodes use your services, repositories and config through DI.
- **HTTP API.** `POST /generate` (one JSON answer), `POST /stream` (Server-Sent Events), `POST /cancel/:requestId`, `GET /health`, `GET /graph-types`, `GET /registry`. A run stops when the client disconnects, and long runs send heartbeats.
- **Thread state.** A LangGraph checkpointer keyed by `thread_id`: Postgres or MongoDB through `forRoot` options, in memory otherwise. MongoDB can prune old checkpoints (`mongodb.retention`).
- **Graph versions.** Several versions of one graph side by side; a request picks `name::version` or gets the default.
- **Models.** Use any LangChain chat model in your nodes. Optionally, `ModelInitializer` builds OpenAI, Anthropic, Bedrock, Mistral and Cohere models from a config (`{ provider, modelName }`) with provider keys from env, and adds tool search for agents with many tools and auto-compaction of long thread histories.

Node 20+, NestJS 10, 11 or 12.

## Install

```bash
npm install @flutchai/flutch-sdk @langchain/core @langchain/langgraph \
  @nestjs/common @nestjs/core @nestjs/platform-express @nestjs/config @nestjs/swagger reflect-metadata
```

Add the LangChain package of your model provider (the quick start uses `@langchain/openai`). Optional: `mongoose` for the MongoDB checkpointer. The Postgres checkpointer ships with the SDK.

## Quick start

A graph builder:

```typescript
// graph.builder.ts
import { Injectable } from "@nestjs/common";
import {
  AbstractGraphBuilder,
  IGraphRequestPayload,
} from "@flutchai/flutch-sdk";
import {
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";

@Injectable()
export class ChatBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  private readonly model = new ChatOpenAI({ model: "gpt-4o-mini" });

  async buildGraph(_payload: IGraphRequestPayload) {
    return new StateGraph(MessagesAnnotation)
      .addNode("chat", async state => ({
        messages: [await this.model.invoke(state.messages)],
      }))
      .addEdge(START, "chat")
      .addEdge("chat", END)
      .compile();
  }
}
```

The module:

```typescript
// app.module.ts
import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { ChatBuilder } from "./graph.builder";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      versioning: [
        {
          baseGraphType: "global.chat",
          versions: [
            { version: "1.0.0", builderClass: ChatBuilder, isDefault: true },
          ],
        },
      ],
      // postgres: { connectionString: process.env.DATABASE_URL },
    }),
  ],
  providers: [ChatBuilder],
})
export class AppModule {}
```

Start it as any Nest app (`NestFactory.create(AppModule)` and `app.listen(3000)`), then:

```bash
curl -s -X POST http://localhost:3000/generate \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-1",
    "input": { "messages": [{ "role": "user", "content": "Hello" }] },
    "config": { "configurable": { "thread_id": "thread-1", "graphSettings": { "graphType": "global.chat" } } }
  }'
```

```json
{
  "requestId": "req-1",
  "text": "Hello! How can I help?",
  "attachments": [],
  "metadata": {},
  "reasoningChains": []
}
```

The answer is the graph's `text` channel if it has one, otherwise the last AI message. Send the same `thread_id` again and the conversation continues from the checkpointer.

## Request and stream

Both `/generate` and `/stream` take the same body:

| Field                                         | Meaning                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| `requestId`                                   | Your id for the run; `POST /cancel/:requestId` stops it                  |
| `input`                                       | The graph's input, as for `graph.invoke(input)`                          |
| `config.configurable.thread_id`               | Thread for the checkpointer                                              |
| `config.configurable.graphSettings.graphType` | `global.chat` (default version) or `global.chat::1.0.0`                  |
| other `config.configurable` keys              | Passed to the graph as is, read them in nodes from `config.configurable` |

`/stream` answers with Server-Sent Events. Every chat model call made inside a node streams as it is generated, and the last event carries the same JSON as `/generate`:

```
event: stream_event
data: {"channel":"text","delta":{"type":"text_chunk","text":"Hel"}}

event: stream_event
data: {"channel":"text","delta":{"type":"text_chunk","text":"lo"}}

event: final
data: {"requestId":"req-1","text":"Hello","attachments":[],"metadata":{},"reasoningChains":[]}
```

A model call tagged `nostream` stays off the stream. `createStaticMessage(text, config)` sends a fixed text to the stream from a node and returns it as an AI message.

## Stopping

`bootstrap()` stops gracefully: on SIGTERM it answers new runs with 503, lets the runs in progress finish (up to `shutdown.drainMs`, env `GRAPH_SHUTDOWN_DRAIN_MS`, default 15 s), closes the app and exits with 0 — also as PID 1 in a container, where Node ignores SIGTERM by default. Keep the bound below the pod's `terminationGracePeriodSeconds` minus its preStop pause. Background work that outlives its request can be counted with `activeRuns.track(promise)`. `bootstrap(AppModule, { shutdown: false })` turns it off; a service that creates the Nest app itself can call `stopOnSignals(app, { drainMs })` and mount `activeRuns.middleware()`.

## Examples

Each example in [`examples/`](./examples) installs and starts on its own. Without API keys the model calls answer with a canned reply, so you can run every one before adding a key.

| Example                                       | Shows                                               |
| --------------------------------------------- | --------------------------------------------------- |
| [01-basic-graph](./examples/01-basic-graph)   | The smallest graph, no model                        |
| [02-chat-agent](./examples/02-chat-agent)     | Chat with history kept per `thread_id`              |
| [03-rag-agent](./examples/03-rag-agent)       | Retrieve, then answer from the context              |
| [04-tool-calling](./examples/04-tool-calling) | Agent loop with tools                               |
| [06-streaming](./examples/06-streaming)       | Token streaming over SSE                            |
| [07-multi-llm](./examples/07-multi-llm)       | One graph, OpenAI, Anthropic or Mistral per request |
| [08-mcp-tools](./examples/08-mcp-tools)       | Tools shaped like MCP tools (mocked)                |

## Models through Flutch

Set `FLUTCH_API_TOKEN` and models built by `ModelInitializer` go through the Flutch model router (`https://router.flutch.ai`) with that one key instead of a key per provider. Without the variable, `ModelInitializer` calls the providers directly with `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and the others.

```typescript
import { ModelInitializer, ModelProvider } from "@flutchai/flutch-sdk";

const models = new ModelInitializer();
const model = await models.initializeChatModel({
  provider: ModelProvider.ANTHROPIC,
  modelName: "claude-haiku-4-5",
});
```

### Tool search for agents with many tools

Every bound tool's schema is sent on every turn. With dozens of tools that is most of the prompt, and models pick the wrong tool more often past 30–50 of them. Turn on tool search and the model sees a few tools plus `search_tools`, and finds the rest when a task needs them:

```typescript
import { isToolSearchCall } from "@flutchai/flutch-sdk";

const modelConfig = {
  modelId,
  toolsConfig,
  toolSearch: { enabled: true, alwaysLoaded: ["list_sites", "list_products"] },
};
const model = await modelInitializer.initializeChatModel(modelConfig);

// In the tools node: search runs in the SDK, against the same catalog.
if (isToolSearchCall(toolCall.name)) {
  const { content } = await modelInitializer.searchTools(
    modelConfig,
    toolCall.args,
    config
  );
  messages.push(
    new ToolMessage({ content, tool_call_id: toolCall.id, name: toolCall.name })
  );
}
```

Pass the same config to `searchTools` that built the model — it names the catalog. Found tools are read from the conversation history, so the graph keeps no extra state. Claude through the Anthropic Messages API loads found tools as deferred definitions (`defer_loading` + `tool_reference`) and keeps the prompt cache; other providers bind the core tools plus the found ones each turn. `alwaysLoaded` also takes a comma-separated string; `maxResults` (default 5) and `minTools` (default 15) tune it.

A `modelId` config reads the model from a catalog: pass your own `ModelConfigFetcher` to `new ModelInitializer(fetcher)`.

### Big tool results out of the context

A tool that returns hundreds of records fills the prompt, and every later step pays for them again. `offloadLargeResults` saves a long list of records as a table and gives the model its columns, row count and first 5 rows, plus `dataset_query` to read the rest with SQL. Any other long result is cut, keeping its start and its end.

```typescript
import {
  createResultOffloader,
  withResultOffload,
  offloadedThisRun,
  executeToolWithAttachments,
} from "@flutchai/flutch-sdk";

const offloader = createResultOffloader({
  // Local tables with @flutchai/datasets (DuckDB), per tenant and thread:
  local: { scope: config => config?.configurable?.tenantId },
});

// A prebuilt ToolNode / createReactAgent: wrap the tools, bind the query tool.
const tools = [
  ...withResultOffload(myTools, offloader),
  ...offloader.queryTools(),
];

// Your own tools node: the same as an option of executeToolWithAttachments.
const { toolMessage } = await executeToolWithAttachments({
  ...params,
  offloadLargeResults: offloader,
});
// Bind offloader.queryTools() for the run once offloadedThisRun(state.messages) is true.
```

Where the table lives: on the Flutch data service when the run carries a Flutch tool-context token (`configurable.toolContextToken`; set `FLUTCH_DATA_SERVICE_URL`), as a scratch table of that run, readable only by it and gone a day after its last read; else locally with `@flutchai/datasets` when it is installed. With neither, long results are only cut. Defaults: results over 2,500 characters with at least 3 records become tables (`wholeChars`, `minRows`, `previewRows`); other results are cut at 20,000 characters (`maxChars`); `tools` limits it to named tools; `enabled: false` turns it off.

### Research with subagents

`runResearch` (or `createResearchTool` for an agent) plans a question, sends collector subagents in parallel with the agent's own tools, reviews what they found (follow-up tasks if something is missing) and writes the answer. Code holds the limits: money and tokens of the whole run, collectors at once and in all, review rounds, tool steps of one collector, time. A limit reached stops new work; the writer has its own reserve to write up what was collected, and when even that is spent the notes come back as they are, with `stopped` saying why.

```typescript
import { createResearchTool } from "@flutchai/flutch-sdk";

const research = createResearchTool({
  models: {
    planner: sonnet,
    collector: haiku,
    reviewer: sonnet,
    writer: sonnet,
  },
  tools: [...mcpTools, ...datasetTools],
  budget: { usd: 1, tokens: 400_000, timeLimitMs: 5 * 60_000 },
  limits: { maxCollectors: 6, maxParallel: 3, reviewRounds: 1 },
  pricing: {
    collector: { input: 1, output: 5 },
    writer: { input: 3, output: 15 },
  },
  onEvent: e => console.log(e.stage, e.id, e.status, e.usd),
});
```

Every stage and every collector reports its cost and tokens through `onEvent` and as a `research` custom event of the calling run, so the trace shows where the money went. Tools that report `usage_metadata.total_cost` count toward the budget. Without `pricing` only tokens are counted.

While a model call runs, its estimated input is held against the budget, so parallel collectors do not all start on the same headroom. Stage calls are tagged `nostream`: their drafts stay out of the reply the user sees. When the agent's tools save big results as tables (`withResultOffload`), pass `queryTools: offloader.queryTools()` so the collectors read those tables with SQL instead of guessing from the preview rows.

## Development

```bash
yarn install
yarn build        # tsup: dist/index.js (ESM), dist/index.cjs (CJS), types
yarn test         # jest
yarn format       # prettier

npm pack
scripts/smoke-install.sh flutchai-flutch-sdk-*.tgz 12                          # fresh project, NestJS 12, ESM and CJS import
scripts/smoke-example.sh examples/02-chat-agent flutchai-flutch-sdk-*.tgz global.chat  # install, boot, /generate, /stream
```

CI runs both scripts on every pull request.

## Publishing

The package is published to [npmjs.org](https://www.npmjs.com/package/@flutchai/flutch-sdk) on every merge to `main` via GitHub Actions.

1. On merge to `main`, the [release workflow](.github/workflows/release.yml) runs.
2. It reads the version from `package.json`.
3. If the git tag `v{version}` does not exist yet, it creates the tag and publishes to npm; if it exists, nothing is published.

Publishing uses [npm OIDC Trusted Publishing](https://docs.npmjs.com/generating-provenance-statements), no npm token secret. Bump the version in `package.json` in the PR that should be released.

## Links

- [GitHub](https://github.com/flutchai/node-sdk)
- [npm](https://www.npmjs.com/package/@flutchai/flutch-sdk)
- [Issues](https://github.com/flutchai/node-sdk/issues)
- [Changelog](./CHANGELOG.md)

## License

MIT
