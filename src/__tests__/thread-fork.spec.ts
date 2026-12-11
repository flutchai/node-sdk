import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import {
  Annotation,
  END,
  interrupt,
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { MongoDBSaver } from "@langchain/langgraph-checkpoint-mongodb";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { INestApplication, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { GraphController } from "../graph/graph.controller";
import { BuilderRegistryService } from "../core/builder-registry.service";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import {
  conversationMessages,
  forkThread,
  ThreadForkError,
} from "../graph/thread-fork";

const State = Annotation.Root({
  ...MessagesAnnotation.spec,
  notes: Annotation<string[]>({
    reducer: (a, b) => [...a, ...b],
    default: () => [],
  }),
});

/** Calls a tool on every turn, then answers with the number of messages it saw. */
function toolGraph(saver: BaseCheckpointSaver = new MemorySaver()) {
  const graph = new StateGraph(State)
    .addNode("agent", async state => {
      const last = state.messages[state.messages.length - 1];
      if (last._getType() === "human") {
        return {
          messages: [
            new AIMessage({
              content: [
                { type: "text", text: "looking it up" },
                {
                  type: "tool_use",
                  id: `call-${state.messages.length}`,
                  name: "lookup",
                  input: {},
                },
              ],
              tool_calls: [
                {
                  id: `call-${state.messages.length}`,
                  name: "lookup",
                  args: {},
                },
              ],
            }),
          ],
        };
      }
      return {
        messages: [new AIMessage(`answer after ${state.messages.length}`)],
        notes: [`turn ${state.messages.length}`],
      };
    })
    .addNode("tools", async state => {
      const call = (state.messages[state.messages.length - 1] as AIMessage)
        .tool_calls![0];
      return {
        messages: [
          new ToolMessage({
            content: "private order data",
            tool_call_id: call.id!,
          }),
        ],
      };
    })
    .addEdge(START, "agent")
    .addConditionalEdges("agent", state => {
      const last = state.messages[state.messages.length - 1] as AIMessage;
      return last.tool_calls?.length ? "tools" : END;
    })
    .addEdge("tools", "agent")
    .compile({ checkpointer: saver });
  return { graph, saver };
}

/** The config the SDK runs a root graph with: its own checkpoint_ns and checkpoint_id. */
const runConfig = (threadId: string) => ({
  configurable: {
    thread_id: threadId,
    checkpoint_ns: "simple",
    checkpoint_id: threadId,
  },
});

const stateOf = (threadId: string) => ({
  configurable: { thread_id: threadId },
});

const types = (messages: BaseMessage[]) => messages.map(m => m._getType());

async function sourceThread() {
  const { graph, saver } = toolGraph();
  await graph.invoke(
    { messages: [new HumanMessage("first")] },
    runConfig("source")
  );
  await graph.invoke(
    { messages: [new HumanMessage("second")] },
    runConfig("source")
  );
  return { graph, saver };
}

describe("forkThread", () => {
  it("copies the whole state and a run on the fork goes on from it, leaving the source as it was", async () => {
    const { graph, saver } = await sourceThread();
    const before = (await graph.getState(stateOf("source"))).values;

    const result = await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
    });

    const forked = await graph.getState(stateOf("fork"));
    expect(forked.values.messages).toHaveLength(8);
    expect(forked.values.notes).toEqual(before.notes);
    expect(forked.next).toEqual([]);
    expect(result).toMatchObject({
      threadId: "fork",
      sourceThreadId: "source",
      messageCount: 8,
    });
    expect(result.channels).toEqual(
      expect.arrayContaining(["messages", "notes"])
    );

    await graph.invoke(
      { messages: [new HumanMessage("third, on the fork")] },
      runConfig("fork")
    );
    const after = await graph.getState(stateOf("fork"));
    expect(after.values.messages).toHaveLength(12);
    expect(after.values.messages[11].content).toBe("answer after 11");
    expect(after.values.notes).toHaveLength(3);

    const source = await graph.getState(stateOf("source"));
    expect(source.values.messages).toHaveLength(8);
    expect(source.values.notes).toEqual(before.notes);
  });

  it("in conversation mode keeps the user's messages and the agent's text, no tool calls or results", async () => {
    const { graph, saver } = await sourceThread();

    const result = await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
      messages: "conversation",
    });

    const messages = (await graph.getState(stateOf("fork"))).values
      .messages as BaseMessage[];
    expect(types(messages)).toEqual(["human", "ai", "ai", "human", "ai", "ai"]);
    expect(
      messages.some(m => JSON.stringify(m).includes("private order"))
    ).toBe(false);
    expect(messages.every(m => !(m as AIMessage).tool_calls?.length)).toBe(
      true
    );
    expect(result.messageCount).toBe(6);

    await graph.invoke(
      { messages: [new HumanMessage("go on")] },
      runConfig("fork")
    );
    const after = (await graph.getState(stateOf("fork"))).values.messages;
    expect(after).toHaveLength(10);
  });

  it("in conversation mode carries only the history unless the graph names more channels", async () => {
    const { graph, saver } = await sourceThread();

    const bare = await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "bare",
      messages: "conversation",
    });
    const withNotes = await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "notes",
      messages: "conversation",
      hooks: { channels: ["notes"] },
    });

    expect(bare.channels).toEqual(["messages"]);
    expect((await graph.getState(stateOf("bare"))).values.notes).toEqual([]);
    expect(withNotes.channels).toEqual(["messages", "notes"]);
    expect((await graph.getState(stateOf("notes"))).values.notes).toHaveLength(
      2
    );
  });

  it("follows the graph's clientMessage: its own lines cut, its notes dropped", async () => {
    const { graph, saver } = toolGraph();
    await graph.invoke(
      {
        messages: [
          new HumanMessage("first\n[Contact memory: owes 500]"),
          new HumanMessage({
            content: "nudge",
            additional_kwargs: { nudge: true },
          }),
        ],
      },
      runConfig("source")
    );

    await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
      messages: "conversation",
      hooks: {
        clientMessage: m =>
          m.additional_kwargs?.nudge
            ? null
            : new HumanMessage({
                id: m.id,
                content: String(m.content).split("\n[")[0],
              }),
      },
    });

    const messages = (await graph.getState(stateOf("fork"))).values
      .messages as BaseMessage[];
    const human = messages.filter(m => m._getType() === "human");
    expect(human.map(m => m.content)).toEqual(["first"]);
  });

  it("forks from a given checkpoint, so later turns of the source stay out", async () => {
    const { graph, saver } = toolGraph();
    await graph.invoke(
      { messages: [new HumanMessage("first")] },
      runConfig("source")
    );
    const shared = (await graph.getState(stateOf("source"))).config
      .configurable!.checkpoint_id as string;
    await graph.invoke(
      { messages: [new HumanMessage("second")] },
      runConfig("source")
    );

    const result = await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
      checkpointId: shared,
    });

    expect(result.sourceCheckpointId).toBe(shared);
    const messages = (await graph.getState(stateOf("fork"))).values.messages;
    expect(messages).toHaveLength(4);
    expect(messages[0].content).toBe("first");
  });

  it("carries only the channels asked for", async () => {
    const { graph, saver } = await sourceThread();

    const result = await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
      channels: ["messages"],
    });

    expect(result.channels).toEqual(["messages"]);
    const values = (await graph.getState(stateOf("fork"))).values;
    expect(values.messages).toHaveLength(8);
    expect(values.notes).toEqual([]);
  });

  it("refuses an unknown channel, a missing source and a target that already has a history", async () => {
    const { saver } = await sourceThread();

    await expect(
      forkThread(saver, {
        sourceThreadId: "source",
        targetThreadId: "fork",
        channels: ["messages", "nope"],
      })
    ).rejects.toMatchObject({ code: "UNKNOWN_CHANNEL" });
    await expect(
      forkThread(saver, { sourceThreadId: "missing", targetThreadId: "fork" })
    ).rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });
    await expect(
      forkThread(saver, { sourceThreadId: "source", targetThreadId: "source" })
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
    });
    await expect(
      forkThread(saver, { sourceThreadId: "source", targetThreadId: "fork" })
    ).rejects.toBeInstanceOf(ThreadForkError);
    await expect(
      forkThread(saver, { sourceThreadId: "source", targetThreadId: "fork" })
    ).rejects.toMatchObject({ code: "TARGET_EXISTS" });
  });

  it("refuses a thread waiting on an interrupt", async () => {
    const saver = new MemorySaver();
    const graph = new StateGraph(MessagesAnnotation)
      .addNode("ask", async () => {
        interrupt("confirm?");
        return { messages: [new AIMessage("done")] };
      })
      .addEdge(START, "ask")
      .addEdge("ask", END)
      .compile({ checkpointer: saver });
    await graph.invoke(
      { messages: [new HumanMessage("go")] },
      runConfig("source")
    );

    await expect(
      forkThread(saver, { sourceThreadId: "source", targetThreadId: "fork" })
    ).rejects.toMatchObject({ code: "RUN_IN_PROGRESS" });
  });
});

describe("forkThread on MongoDBSaver", () => {
  let server: MongoMemoryServer;
  let client: MongoClient;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri());
  });

  afterAll(async () => {
    await client.close();
    await server.stop();
  });

  it("forks a thread kept in Mongo, and the fork goes on from it", async () => {
    const saver = new MongoDBSaver({ client, dbName: "fork" });
    const { graph } = toolGraph(saver);
    await graph.invoke(
      { messages: [new HumanMessage("first")] },
      runConfig("source")
    );

    await forkThread(saver, {
      sourceThreadId: "source",
      targetThreadId: "fork",
      messages: "conversation",
    });
    await graph.invoke(
      { messages: [new HumanMessage("second")] },
      runConfig("fork")
    );

    const fork = (await graph.getState(stateOf("fork"))).values;
    expect(types(fork.messages)).toEqual([
      "human",
      "ai",
      "ai",
      "human",
      "ai",
      "tool",
      "ai",
    ]);
    expect(fork.notes).toHaveLength(1);
    const source = (await graph.getState(stateOf("source"))).values;
    expect(source.messages).toHaveLength(4);
  });
});

describe("conversationMessages", () => {
  it("drops system messages, tool results, tool-only calls and reasoning", () => {
    const kept = conversationMessages([
      new SystemMessage("contact memory"),
      new HumanMessage("hi"),
      new AIMessage({
        content: [
          { type: "thinking", thinking: "hmm", signature: "s" },
          { type: "tool_use", id: "c1", name: "lookup", input: {} },
        ],
        tool_calls: [{ id: "c1", name: "lookup", args: {} }],
      }),
      new ToolMessage({ content: "result", tool_call_id: "c1" }),
      new AIMessage({
        content: [
          { type: "thinking", thinking: "hmm", signature: "s" },
          { type: "text", text: "hello" },
        ],
        additional_kwargs: { reasoning: "r" },
      }),
      new AIMessage(""),
    ]);

    expect(types(kept)).toEqual(["human", "ai"]);
    expect(kept[1].content).toEqual([{ type: "text", text: "hello" }]);
    expect(kept[1].additional_kwargs).toEqual({});
  });
});

describe("POST /threads/fork", () => {
  const saver = new MemorySaver();

  @Module({
    controllers: [GraphController],
    providers: [
      { provide: "GRAPH_SERVICE", useValue: {} },
      {
        provide: BuilderRegistryService,
        useValue: {
          getBuilders: () => [
            { graphType: "open::1.0.0", threadFork: () => ({}) },
            { graphType: "closed::1.0.0", threadFork: () => null },
          ],
        },
      },
      { provide: "CHECKPOINTER", useValue: saver },
    ],
  })
  class ForkTestModule {}

  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await NestFactory.create(ForkTestModule, { logger: false });
    await app.listen(0);
    url = await app.getUrl();
    const { graph } = toolGraph(saver);
    await graph.invoke(
      { messages: [new HumanMessage("first")] },
      runConfig("source")
    );
  });

  afterAll(() => app.close());

  const fork = (body: unknown) =>
    fetch(`${url}/threads/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("creates the fork and answers a second one with 409 TARGET_EXISTS", async () => {
    const created = await fork({
      sourceThreadId: "source",
      targetThreadId: "fork",
      messages: "conversation",
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      threadId: "fork",
      messageCount: 3,
    });

    const again = await fork({
      sourceThreadId: "source",
      targetThreadId: "fork",
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "TARGET_EXISTS" });

    const missing = await fork({ sourceThreadId: "nope", targetThreadId: "x" });
    expect(missing.status).toBe(404);
  });

  it("follows the graph named: 422 NOT_SUPPORTED for a graph that refuses forks, 400 for an unknown one", async () => {
    const open = await fork({
      sourceThreadId: "source",
      targetThreadId: "open",
      graphType: "open::1.0.0",
    });
    expect(open.status).toBe(201);

    const closed = await fork({
      sourceThreadId: "source",
      targetThreadId: "closed",
      graphType: "closed::1.0.0",
    });
    expect(closed.status).toBe(422);
    expect(await closed.json()).toMatchObject({ code: "NOT_SUPPORTED" });

    const unknown = await fork({
      sourceThreadId: "source",
      targetThreadId: "unknown",
      graphType: "nope::1.0.0",
    });
    expect(unknown.status).toBe(400);
  });
});
