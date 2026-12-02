/**
 * Research with subagents: a planner splits the question into tasks, collector subagents work the tasks in parallel
 * with the agent's own tools (MCP servers, datasets, search), a reviewer checks what came back and may send follow-up
 * tasks, and a writer turns the notes into the answer.
 *
 * Code holds the limits, not prompt text: the money (USD) and tokens of the whole run, how many collectors run at once
 * and in all, the review rounds, the tool steps of one collector and the time. A limit reached stops new work; what was
 * collected is still written up (the writer has its own reserve), or returned as notes when even that is spent, with
 * `stopped` saying why. Each stage and each subagent reports its cost through `onEvent` (and as a `research` custom
 * event of the calling run when a config is given), so a trace shows where the money went.
 *
 * ```ts
 * const result = await runResearch("Which EU markets fit us next?", {
 *   models: { planner: sonnet, collector: haiku, reviewer: sonnet, writer: sonnet },
 *   tools: [...mcpTools, ...datasetTools],
 *   budget: { usd: 1, tokens: 400_000, timeLimitMs: 5 * 60_000 },
 *   pricing: { input: 3, output: 15 },
 * });
 * ```
 */

import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import { DynamicStructuredTool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { NO_STREAM_TAG } from "../messages/auto-compact";
import { dispatchCustomEvent } from "@langchain/core/callbacks/dispatch";
import { z } from "zod";

export type ResearchStage = "planner" | "collector" | "reviewer" | "writer";

/** A chat model a stage calls; tools are bound by the engine (or already bound, with `executeTool`). */
export type ResearchModel = Pick<BaseChatModel, "invoke"> & {
  bindTools?: BaseChatModel["bindTools"];
};

/** USD per million tokens, input and output. */
export interface TokenPrice {
  input: number;
  output: number;
}

export interface ResearchBudget {
  /** USD for the whole run (models, plus tools that report `usage_metadata.total_cost`). */
  usd?: number;
  /** Input + output tokens of every model call. */
  tokens?: number;
  /** Wall time of the run. */
  timeLimitMs?: number;
  /** Share of the money and tokens kept for the writer. Default 0.15. */
  writerReserve?: number;
}

export interface ResearchLimits {
  /** Collector tasks in all, follow-ups included. Default 6. */
  maxCollectors?: number;
  /** Collectors at once. Default 3. */
  maxParallel?: number;
  /** Review rounds (0: no review). Default 1. */
  reviewRounds?: number;
  /** Tool-calling steps of one collector. Default 8. */
  collectorSteps?: number;
}

/** One tool call of a collector, run by the caller instead of the engine (tools bound outside, e.g. a remote runtime). */
export type ResearchToolExecutor = (
  call: { id: string; name: string; args: Record<string, unknown> },
  config?: RunnableConfig
) => Promise<{ content: string; costUsd?: number }>;

export interface ResearchEvent {
  type: "stage" | "subagent";
  stage: ResearchStage;
  /** The collector task's id (subagent events). */
  id?: string;
  status: "started" | "done" | "stopped" | "failed";
  usd: number;
  tokens: number;
  ms: number;
  toolCalls?: number;
  note?: string;
}

export interface ResearchOptions {
  /** A model for every stage, or one per stage (`collector` required when they differ). */
  models:
    | ResearchModel
    | ({ collector: ResearchModel } & Partial<
        Record<ResearchStage, ResearchModel>
      >);
  /** The agent's own tools the collectors use. */
  tools?: StructuredToolInterface[];
  /**
   * Tools that read what `tools` saved out of the context, e.g. `offloader.queryTools()` when they are wrapped with
   * `withResultOffload`: given to every collector, so a big result kept as a table is read with SQL, not guessed from
   * its preview rows.
   */
  queryTools?: StructuredToolInterface[];
  /** Runs a collector's tool call when the tools are not LangChain tools here (the model already has them bound). */
  executeTool?: ResearchToolExecutor;
  budget?: ResearchBudget;
  limits?: ResearchLimits;
  /** USD of a model call from its tokens: one price, one per stage, or a function. Without it only tokens are counted. */
  pricing?:
    | TokenPrice
    | Partial<Record<ResearchStage, TokenPrice>>
    | ((
        stage: ResearchStage,
        usage: { input: number; output: number }
      ) => number);
  /** What the collectors should know (the domain, sources to prefer, the answer's language). */
  instructions?: string;
  onEvent?: (event: ResearchEvent) => void;
  /** The calling run's config: events go out as its `research` custom events; also cancels with its signal. */
  config?: RunnableConfig;
}

export interface ResearchTaskResult {
  id: string;
  question: string;
  notes: string;
  status: "done" | "stopped" | "failed";
  usd: number;
  tokens: number;
  toolCalls: number;
}

export interface ResearchResult {
  /** The answer; when the writer could not run, the collected notes. */
  report: string;
  tasks: ResearchTaskResult[];
  /** Why the run stopped early: "budget_usd", "budget_tokens", "time", "cancelled"; absent when it finished. */
  stopped?: "budget_usd" | "budget_tokens" | "time" | "cancelled";
  /** True when the report is the notes as collected, not the writer's answer. */
  partial: boolean;
  usd: number;
  tokens: number;
  ms: number;
  reviewRounds: number;
}

/** A limit reached: new work stops; what was collected stays. */
export class ResearchStopped extends Error {
  constructor(readonly reason: NonNullable<ResearchResult["stopped"]>) {
    super(`research stopped: ${reason}`);
  }
}

const DEFAULT_LIMITS: Required<ResearchLimits> = {
  maxCollectors: 6,
  maxParallel: 3,
  reviewRounds: 1,
  collectorSteps: 8,
};

/** The run's spend and its limits. `reserve` keeps the writer's share out of reach of the other stages. */
class Meter {
  usd = 0;
  tokens = 0;
  /** Estimated input of the model calls under way: parallel collectors must not all start on the same headroom. */
  pendingUsd = 0;
  pendingTokens = 0;
  readonly started = Date.now();
  constructor(
    private readonly budget: ResearchBudget,
    private readonly signal?: AbortSignal
  ) {}

  private share(stage: ResearchStage) {
    return stage === "writer" ? 1 : 1 - (this.budget.writerReserve ?? 0.15);
  }

  /** Why no more work of this stage may start (`next`: the estimate of the call about to start), or null. */
  over(
    stage: ResearchStage,
    next: { usd: number; tokens: number } = { usd: 0, tokens: 0 }
  ): ResearchStopped | null {
    if (this.signal?.aborted) return new ResearchStopped("cancelled");
    const share = this.share(stage);
    if (
      this.budget.usd !== undefined &&
      this.usd + this.pendingUsd + next.usd >= this.budget.usd * share
    )
      return new ResearchStopped("budget_usd");
    if (
      this.budget.tokens !== undefined &&
      this.tokens + this.pendingTokens + next.tokens >=
        this.budget.tokens * share
    )
      return new ResearchStopped("budget_tokens");
    if (
      this.budget.timeLimitMs !== undefined &&
      Date.now() - this.started >=
        this.budget.timeLimitMs * (stage === "writer" ? 1 : 0.85)
    )
      return new ResearchStopped("time");
    return null;
  }

  check(stage: ResearchStage, next?: { usd: number; tokens: number }): void {
    const stop = this.over(stage, next);
    if (stop) throw stop;
  }
}

function priceOf(
  options: ResearchOptions,
  stage: ResearchStage,
  input: number,
  output: number
): number {
  const p = options.pricing;
  if (!p) return 0;
  if (typeof p === "function") return p(stage, { input, output });
  const price: TokenPrice | undefined =
    "input" in p && typeof (p as TokenPrice).input === "number"
      ? (p as TokenPrice)
      : (p as Partial<Record<ResearchStage, TokenPrice>>)[stage];
  if (!price) return 0;
  return (input * price.input + output * price.output) / 1_000_000;
}

function modelFor(
  options: ResearchOptions,
  stage: ResearchStage
): ResearchModel {
  const m = options.models as any;
  if (typeof m?.invoke === "function") return m;
  return m[stage] ?? m.collector;
}

const textOf = (message: BaseMessage): string => {
  const c = message.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c
      .map(p =>
        typeof p === "string"
          ? p
          : (p as any)?.type === "text"
            ? (p as any).text
            : ""
      )
      .join("");
  return "";
};

/** The first JSON object in a model's text (fenced or bare). */
export function jsonIn(text: string): any {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const candidates = [
    fenced,
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      return JSON.parse(c);
    } catch {
      /* next */
    }
  }
  return undefined;
}

interface Call {
  usd: number;
  tokens: number;
}

/** A model call counted on the meter (and on the caller's tally). */
async function invoke(
  options: ResearchOptions,
  meter: Meter,
  stage: ResearchStage,
  model: ResearchModel,
  messages: BaseMessage[],
  tally: Call
): Promise<AIMessage> {
  // The call's input, estimated from its text (about 3 characters a token), is
  // held on the meter while it runs.
  const chars = messages.reduce((n, m) => n + textOf(m).length, 0);
  const estimate = {
    tokens: Math.ceil(chars / 3),
    usd: priceOf(options, stage, Math.ceil(chars / 3), 0),
  };
  meter.check(stage, estimate);
  meter.pendingUsd += estimate.usd;
  meter.pendingTokens += estimate.tokens;
  let reply: AIMessage;
  try {
    // Traced like any model call, but kept out of the reply's text stream:
    // the agent's model answers from the report, not the stages' drafts.
    reply = (await model.invoke(messages, {
      runName: `research.${stage}`,
      tags: [NO_STREAM_TAG],
      ...(options.config?.signal ? { signal: options.config.signal } : {}),
    })) as AIMessage;
  } finally {
    meter.pendingUsd -= estimate.usd;
    meter.pendingTokens -= estimate.tokens;
  }
  const usage = reply.usage_metadata as
    | { input_tokens?: number; output_tokens?: number }
    | undefined;
  const input = usage?.input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  const usd = priceOf(options, stage, input, output);
  meter.usd += usd;
  meter.tokens += input + output;
  tally.usd += usd;
  tally.tokens += input + output;
  return reply;
}

function emit(options: ResearchOptions, event: ResearchEvent): void {
  try {
    options.onEvent?.(event);
  } catch {
    /* a listener never stops the run */
  }
  if (options.config)
    dispatchCustomEvent("research", event, options.config).catch(
      () => undefined
    );
}

const PLANNER = (max: number) =>
  `You plan a research. Split the user's question into at most ${max} independent tasks a researcher with tools can answer on its own; ` +
  `one task when the question is narrow. Each task is a precise question with what to find and how to know it is found. ` +
  `Answer with JSON only: {"tasks":[{"id":"t1","question":"…"}]}`;

const COLLECTOR = (instructions?: string) =>
  [
    "You are a researcher working one task of a larger research. Use the tools to find facts; prefer primary sources and exact numbers.",
    "When done, answer with your notes: FINDINGS (each fact with its source or tool), GAPS (what you could not find or check).",
    "Never invent a fact a tool did not give you.",
    instructions ? `Context: ${instructions}` : "",
  ]
    .filter(Boolean)
    .join("\n");

const REVIEWER = (left: number) =>
  `You review a research's notes against the question. Name what is missing, contradicted or unsupported. ` +
  `Answer with JSON only: {"complete":true} or {"complete":false,"followUps":[{"id":"f1","question":"…"}]} with at most ${left} follow-up tasks.`;

const WRITER = (instructions?: string) =>
  [
    "Write the answer to the user's question from the research notes only. Keep sources next to the facts they support.",
    "Say plainly what the notes do not cover. Never add facts that are not in the notes.",
    instructions ? `Context: ${instructions}` : "",
  ]
    .filter(Boolean)
    .join("\n");

async function plan(
  question: string,
  options: ResearchOptions,
  meter: Meter,
  max: number
): Promise<Array<{ id: string; question: string }>> {
  const tally = { usd: 0, tokens: 0 };
  const started = Date.now();
  emit(options, {
    type: "stage",
    stage: "planner",
    status: "started",
    usd: 0,
    tokens: 0,
    ms: 0,
  });
  try {
    const reply = await invoke(
      options,
      meter,
      "planner",
      modelFor(options, "planner"),
      [new SystemMessage(PLANNER(max)), new HumanMessage(question)],
      tally
    );
    const tasks = (jsonIn(textOf(reply))?.tasks ?? [])
      .filter(
        (t: any) => t && typeof t.question === "string" && t.question.trim()
      )
      .slice(0, max)
      .map((t: any, i: number) => ({
        id: String(t.id ?? `t${i + 1}`),
        question: t.question.trim(),
      }));
    emit(options, {
      type: "stage",
      stage: "planner",
      status: "done",
      ...tally,
      ms: Date.now() - started,
      note: `${tasks.length} tasks`,
    });
    return tasks.length ? tasks : [{ id: "t1", question }];
  } catch (error) {
    emit(options, {
      type: "stage",
      stage: "planner",
      status: error instanceof ResearchStopped ? "stopped" : "failed",
      ...tally,
      ms: Date.now() - started,
      note: error instanceof Error ? error.message.slice(0, 200) : undefined,
    });
    if (error instanceof ResearchStopped) throw error;
    return [{ id: "t1", question }];
  }
}

async function collect(
  task: { id: string; question: string },
  question: string,
  options: ResearchOptions,
  meter: Meter,
  steps: number
): Promise<ResearchTaskResult> {
  const tally = { usd: 0, tokens: 0 };
  const started = Date.now();
  let toolCalls = 0;
  const byName = new Map(
    [...(options.tools ?? []), ...(options.queryTools ?? [])].map(t => [
      t.name,
      t,
    ])
  );
  const tools = [...byName.values()];
  const base = modelFor(options, "collector");
  const model =
    tools.length && base.bindTools
      ? (base.bindTools(tools) as unknown as ResearchModel)
      : base;
  const messages: BaseMessage[] = [
    new SystemMessage(COLLECTOR(options.instructions)),
    new HumanMessage(
      `The research question: ${question}\n\nYour task: ${task.question}`
    ),
  ];
  const found: string[] = [];
  emit(options, {
    type: "subagent",
    stage: "collector",
    id: task.id,
    status: "started",
    usd: 0,
    tokens: 0,
    ms: 0,
  });
  const finish = (
    status: ResearchTaskResult["status"],
    notes: string,
    note?: string
  ): ResearchTaskResult => {
    emit(options, {
      type: "subagent",
      stage: "collector",
      id: task.id,
      status,
      ...tally,
      ms: Date.now() - started,
      toolCalls,
      note,
    });
    return {
      id: task.id,
      question: task.question,
      notes,
      status,
      usd: tally.usd,
      tokens: tally.tokens,
      toolCalls,
    };
  };
  try {
    for (let step = 0; ; step++) {
      const reply = await invoke(
        options,
        meter,
        "collector",
        model,
        messages,
        tally
      );
      messages.push(reply);
      const calls = reply.tool_calls ?? [];
      if (!calls.length || step >= steps)
        return finish("done", textOf(reply) || found.join("\n\n"));
      const results = await Promise.all(
        calls.map(async call => {
          meter.check("collector");
          toolCalls++;
          const id = call.id ?? `${task.id}_${toolCalls}`;
          try {
            let content: string;
            let costUsd = 0;
            if (options.executeTool) {
              const out = await options.executeTool(
                { id, name: call.name, args: call.args ?? {} },
                options.config
              );
              content = out.content;
              costUsd = out.costUsd ?? 0;
            } else {
              const tool = byName.get(call.name);
              if (!tool) throw new Error(`no tool ${call.name}`);
              const out: any = await tool.invoke(
                call.args ?? {},
                options.config
              );
              content =
                typeof out === "string"
                  ? out
                  : typeof out?.content === "string"
                    ? out.content
                    : JSON.stringify(out);
              const cost =
                out?.artifact?.usage_metadata?.total_cost ??
                out?.usage_metadata?.total_cost;
              if (typeof cost === "number" && cost > 0) costUsd = cost;
            }
            meter.usd += costUsd;
            tally.usd += costUsd;
            found.push(`${call.name}: ${content.slice(0, 2_000)}`);
            return new ToolMessage({
              content,
              tool_call_id: id,
              name: call.name,
            });
          } catch (error) {
            if (error instanceof ResearchStopped) throw error;
            return new ToolMessage({
              content: `${call.name} failed: ${error instanceof Error ? error.message : String(error)}`,
              tool_call_id: id,
              name: call.name,
            });
          }
        })
      );
      messages.push(...results);
    }
  } catch (error) {
    if (error instanceof ResearchStopped) {
      const last = [...messages]
        .reverse()
        .find(m => m instanceof AIMessage && textOf(m));
      const notes = [last ? textOf(last) : "", ...found]
        .filter(Boolean)
        .join("\n\n");
      return finish(
        "stopped",
        notes
          ? `${notes}\n\nGAPS: stopped early (${error.reason}).`
          : `GAPS: stopped before any finding (${error.reason}).`,
        error.reason
      );
    }
    return finish(
      "failed",
      found.join("\n\n"),
      error instanceof Error ? error.message.slice(0, 200) : String(error)
    );
  }
}

/** Runs tasks with at most `parallel` at once; a task not started before a stop is left out. */
async function collectAll(
  tasks: Array<{ id: string; question: string }>,
  question: string,
  options: ResearchOptions,
  meter: Meter,
  limits: Required<ResearchLimits>
): Promise<ResearchTaskResult[]> {
  const out: ResearchTaskResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      if (meter.over("collector")) return;
      const task = tasks[next++];
      out.push(
        await collect(task, question, options, meter, limits.collectorSteps)
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, limits.maxParallel) }, worker)
  );
  return tasks
    .map(t => out.find(r => r.id === t.id))
    .filter((r): r is ResearchTaskResult => !!r);
}

const notesText = (tasks: ResearchTaskResult[]) =>
  tasks
    .map(
      t =>
        `## ${t.id}: ${t.question}${t.status !== "done" ? ` (${t.status})` : ""}\n${t.notes || "(nothing found)"}`
    )
    .join("\n\n");

async function review(
  question: string,
  tasks: ResearchTaskResult[],
  left: number,
  options: ResearchOptions,
  meter: Meter
): Promise<Array<{ id: string; question: string }>> {
  const tally = { usd: 0, tokens: 0 };
  const started = Date.now();
  emit(options, {
    type: "stage",
    stage: "reviewer",
    status: "started",
    usd: 0,
    tokens: 0,
    ms: 0,
  });
  try {
    const reply = await invoke(
      options,
      meter,
      "reviewer",
      modelFor(options, "reviewer"),
      [
        new SystemMessage(REVIEWER(left)),
        new HumanMessage(`Question: ${question}\n\n${notesText(tasks)}`),
      ],
      tally
    );
    const parsed = jsonIn(textOf(reply));
    const followUps =
      parsed?.complete === true
        ? []
        : (parsed?.followUps ?? [])
            .filter(
              (t: any) =>
                t && typeof t.question === "string" && t.question.trim()
            )
            .slice(0, left)
            .map((t: any, i: number) => ({
              id: `${String(t.id ?? `f${i + 1}`)}`,
              question: t.question.trim(),
            }));
    emit(options, {
      type: "stage",
      stage: "reviewer",
      status: "done",
      ...tally,
      ms: Date.now() - started,
      note: `${followUps.length} follow-ups`,
    });
    return followUps;
  } catch (error) {
    emit(options, {
      type: "stage",
      stage: "reviewer",
      status: error instanceof ResearchStopped ? "stopped" : "failed",
      ...tally,
      ms: Date.now() - started,
    });
    if (error instanceof ResearchStopped) throw error;
    return [];
  }
}

/** Runs one research: plan, collect in parallel, review, write — within the budget. */
export async function runResearch(
  question: string,
  options: ResearchOptions
): Promise<ResearchResult> {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  const meter = new Meter(options.budget ?? {}, options.config?.signal);
  const tasks: ResearchTaskResult[] = [];
  let stopped: ResearchResult["stopped"];
  let rounds = 0;
  try {
    const planned = await plan(question, options, meter, limits.maxCollectors);
    tasks.push(
      ...(await collectAll(planned, question, options, meter, limits))
    );
    if (tasks.length < planned.length)
      throw meter.over("collector") ?? new ResearchStopped("budget_usd");
    while (
      rounds < limits.reviewRounds &&
      tasks.length < limits.maxCollectors
    ) {
      rounds++;
      const followUps = await review(
        question,
        tasks,
        limits.maxCollectors - tasks.length,
        options,
        meter
      );
      if (!followUps.length) break;
      const seen = new Set(tasks.map(t => t.id));
      const fresh = followUps.map((f, i) =>
        seen.has(f.id) ? { ...f, id: `r${rounds}_${i + 1}` } : f
      );
      const more = await collectAll(fresh, question, options, meter, limits);
      tasks.push(...more);
      if (more.length < fresh.length)
        throw meter.over("collector") ?? new ResearchStopped("budget_usd");
    }
  } catch (error) {
    if (!(error instanceof ResearchStopped)) throw error;
    stopped = error.reason;
  }
  stopped ??= tasks.find(t => t.status === "stopped")
    ? (meter.over("collector")?.reason ?? "budget_usd")
    : undefined;

  const notes = notesText(tasks);
  const tally = { usd: 0, tokens: 0 };
  const started = Date.now();
  let report: string | undefined;
  if (tasks.length && !meter.over("writer")) {
    emit(options, {
      type: "stage",
      stage: "writer",
      status: "started",
      usd: 0,
      tokens: 0,
      ms: 0,
    });
    try {
      const reply = await invoke(
        options,
        meter,
        "writer",
        modelFor(options, "writer"),
        [
          new SystemMessage(WRITER(options.instructions)),
          new HumanMessage(
            `Question: ${question}\n\n${stopped ? `The research stopped early (${stopped}); say what is left unchecked.\n\n` : ""}${notes}`
          ),
        ],
        tally
      );
      report = textOf(reply);
      emit(options, {
        type: "stage",
        stage: "writer",
        status: "done",
        ...tally,
        ms: Date.now() - started,
      });
    } catch (error) {
      if (error instanceof ResearchStopped) stopped ??= error.reason;
      emit(options, {
        type: "stage",
        stage: "writer",
        status: error instanceof ResearchStopped ? "stopped" : "failed",
        ...tally,
        ms: Date.now() - started,
      });
    }
  }
  if (report === undefined) stopped ??= meter.over("writer")?.reason;
  return {
    report:
      report ??
      (notes
        ? `Research stopped (${stopped ?? "writer failed"}): the notes as collected.\n\n${notes}`
        : "The research found nothing before it stopped."),
    partial: report === undefined,
    tasks,
    ...(stopped ? { stopped } : {}),
    usd: meter.usd,
    tokens: meter.tokens,
    ms: Date.now() - meter.started,
    reviewRounds: rounds,
  };
}

/**
 * The research as a tool an agent calls: `research({question})` runs `runResearch` with the agent's tools and answers
 * with the report (cost and stop reason at the end). The calling run's config is passed on for events and cancelling.
 */
export function createResearchTool(
  options: Omit<ResearchOptions, "config"> & {
    name?: string;
    description?: string;
  }
): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: options.name ?? "research",
    description:
      options.description ??
      "Research a question that needs several sources or steps: plans it, sends researchers in parallel with the agent's tools, checks what they found and writes a report with sources. Slower and costlier than one tool call: use it for questions one search cannot answer.",
    schema: z.object({
      question: z
        .string()
        .describe(
          "The full question, with everything the researchers need to know"
        ),
    }),
    func: async ({ question }, _runManager, config) => {
      const result = await runResearch(question, { ...options, config });
      const tail = `\n\n(research: ${result.tasks.length} tasks, $${result.usd.toFixed(3)}, ${result.tokens} tokens${result.stopped ? `, stopped: ${result.stopped}` : ""})`;
      return result.report + tail;
    },
  });
}
