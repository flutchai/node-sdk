import { AIMessage, BaseMessage } from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import {
  createResearchTool,
  jsonIn,
  runResearch,
  type ResearchEvent,
  type ResearchModel,
} from "../research";

const usage = (input: number, output: number) => ({
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
});

/** A scripted model: answers by the stage its system prompt names; collectors call `lookup` once, then report. */
function fakeModel(
  opts: { tasks?: number; followUps?: number; tokens?: number } = {}
) {
  const calls: string[] = [];
  let reviewed = 0;
  const model: ResearchModel = {
    bindTools: (() => model) as any,
    invoke: (async (messages: BaseMessage[]) => {
      const system = String(messages[0].content);
      const last = messages[messages.length - 1];
      const tokens = opts.tokens ?? 1_000;
      if (system.startsWith("You plan")) {
        calls.push("planner");
        const tasks = Array.from({ length: opts.tasks ?? 3 }, (_, i) => ({
          id: `t${i + 1}`,
          question: `part ${i + 1}`,
        }));
        return new AIMessage({
          content: JSON.stringify({ tasks }),
          usage_metadata: usage(tokens, 100),
        });
      }
      if (system.startsWith("You review")) {
        calls.push("reviewer");
        const followUps =
          reviewed++ === 0 && opts.followUps
            ? Array.from({ length: opts.followUps }, (_, i) => ({
                id: `f${i + 1}`,
                question: `more ${i + 1}`,
              }))
            : [];
        return new AIMessage({
          content: JSON.stringify(
            followUps.length
              ? { complete: false, followUps }
              : { complete: true }
          ),
          usage_metadata: usage(tokens, 50),
        });
      }
      if (system.startsWith("Write the answer")) {
        calls.push("writer");
        return new AIMessage({
          content: "REPORT",
          usage_metadata: usage(tokens, 300),
        });
      }
      calls.push("collector");
      if (last._getType() === "tool")
        return new AIMessage({
          content: `FINDINGS: ${String(last.content)}`,
          usage_metadata: usage(tokens, 80),
        });
      return new AIMessage({
        content: "",
        tool_calls: [
          { id: `c${calls.length}`, name: "lookup", args: { q: "x" } },
        ],
        usage_metadata: usage(tokens, 20),
      });
    }) as any,
  };
  return { model, calls };
}

const lookup = new DynamicStructuredTool({
  name: "lookup",
  description: "look something up",
  schema: z.object({ q: z.string() }),
  func: async ({ q }) => `fact about ${q}`,
});

describe("runResearch", () => {
  it("plans, collects in parallel with the agent's tools, reviews and writes", async () => {
    const { model, calls } = fakeModel({ tasks: 3 });
    const events: ResearchEvent[] = [];
    let running = 0;
    let peak = 0;
    const slowLookup = new DynamicStructuredTool({
      name: "lookup",
      description: "look",
      schema: z.object({ q: z.string() }),
      func: async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise(r => setTimeout(r, 20));
        running--;
        return "fact";
      },
    });
    const result = await runResearch("What is up?", {
      models: model,
      tools: [slowLookup],
      limits: { maxParallel: 2 },
      pricing: { input: 3, output: 15 },
      onEvent: e => events.push(e),
    });
    expect(result.report).toBe("REPORT");
    expect(result.partial).toBe(false);
    expect(result.stopped).toBeUndefined();
    expect(result.tasks.map(t => t.status)).toEqual(["done", "done", "done"]);
    expect(result.tasks.every(t => t.toolCalls === 1)).toBe(true);
    expect(peak).toBe(2);
    expect(calls.filter(c => c === "reviewer")).toHaveLength(1);
    expect(result.usd).toBeGreaterThan(0);
    const subagents = events.filter(
      e => e.type === "subagent" && e.status === "done"
    );
    expect(subagents).toHaveLength(3);
    expect(subagents.every(e => e.usd > 0 && e.tokens > 0)).toBe(true);
    expect(events.map(e => `${e.stage}:${e.status}`)).toContain("writer:done");
  });

  it("uses a model per stage", async () => {
    const cheap = fakeModel();
    const strong = fakeModel();
    await runResearch("q", {
      models: {
        collector: cheap.model,
        planner: strong.model,
        reviewer: strong.model,
        writer: strong.model,
      },
      tools: [lookup],
    });
    expect(new Set(cheap.calls)).toEqual(new Set(["collector"]));
    expect(strong.calls).toEqual(["planner", "reviewer", "writer"]);
  });

  it("sends the reviewer's follow-ups as new tasks within the collector limit", async () => {
    const { model } = fakeModel({ tasks: 2, followUps: 5 });
    const result = await runResearch("q", {
      models: model,
      tools: [lookup],
      limits: { maxCollectors: 4, reviewRounds: 2 },
    });
    expect(result.tasks).toHaveLength(4);
    expect(result.tasks.slice(2).map(t => t.question)).toEqual([
      "more 1",
      "more 2",
    ]);
    // No room for more tasks: no second review.
    expect(result.reviewRounds).toBe(1);
  });

  it("stops at the USD budget and returns what was collected", async () => {
    const { model, calls } = fakeModel({ tasks: 6 });
    // $0.003 + $0.0015 per model call at these prices: the planner and a few collector steps fit, then the budget is spent.
    const result = await runResearch("q", {
      models: model,
      tools: [lookup],
      budget: { usd: 0.02, writerReserve: 0.3 },
      limits: { maxParallel: 1 },
      pricing: { input: 3, output: 15 },
    });
    expect(result.stopped).toBe("budget_usd");
    expect(result.tasks.length).toBeGreaterThan(0);
    expect(result.tasks.length).toBeLessThan(6);
    expect(calls).not.toContain("reviewer");
    // The writer's reserve still pays for the write-up of what was found.
    expect(result.report).toBe("REPORT");
    expect(result.usd).toBeLessThanOrEqual(0.02 + 0.006);
  });

  it("returns the notes as collected when even the writer's reserve is spent", async () => {
    const { model, calls } = fakeModel({ tasks: 3 });
    const result = await runResearch("q", {
      models: model,
      tools: [lookup],
      budget: { tokens: 2_500, writerReserve: 0 },
      limits: { maxParallel: 1 },
    });
    expect(result.stopped).toBe("budget_tokens");
    expect(result.partial).toBe(true);
    expect(calls).not.toContain("writer");
    expect(result.report).toContain("Research stopped (budget_tokens)");
    expect(result.report).toContain("fact about x");
  });

  it("stops new work at the time limit", async () => {
    const { model } = fakeModel({ tasks: 4 });
    const slow = new DynamicStructuredTool({
      name: "lookup",
      description: "slow",
      schema: z.object({ q: z.string() }),
      func: async () => {
        await new Promise(r => setTimeout(r, 60));
        return "late fact";
      },
    });
    const result = await runResearch("q", {
      models: model,
      tools: [slow],
      budget: { timeLimitMs: 100 },
      limits: { maxParallel: 1 },
    });
    expect(result.stopped).toBe("time");
    expect(result.tasks.length).toBeLessThan(4);
  });

  it("counts a paid tool's reported cost", async () => {
    const { model } = fakeModel({ tasks: 1 });
    const result = await runResearch("q", {
      models: model,
      executeTool: async () => ({ content: "paid fact", costUsd: 0.25 }),
      limits: { reviewRounds: 0 },
    });
    expect(result.usd).toBeCloseTo(0.25);
    expect(result.tasks[0].usd).toBeCloseTo(0.25);
  });

  it("is a tool an agent calls", async () => {
    const { model } = fakeModel({ tasks: 1 });
    const tool = createResearchTool({
      models: model,
      tools: [lookup],
      limits: { reviewRounds: 0 },
    });
    const out = await tool.invoke({ question: "q" });
    expect(out).toContain("REPORT");
    expect(out).toContain("research: 1 tasks");
  });

  it("reads JSON fenced or bare", () => {
    expect(jsonIn('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(jsonIn('Plan: {"a":2} done')).toEqual({ a: 2 });
    expect(jsonIn("no json")).toBeUndefined();
  });
});
