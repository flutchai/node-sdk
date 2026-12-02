/**
 * Big tool results out of the model's context.
 *
 * A tool that returns a long list of records (an MCP search, a CRM export, a SQL tool) fills the context with rows the
 * model mostly does not need, and every later step pays for them again. With `offloadLargeResults` the list is saved
 * as a table and the model gets its columns, row count and first rows, plus a `dataset_query` tool to read the rest
 * with SQL. Any other long result is cut, keeping its start and its end.
 *
 * Where the table lives:
 * - `service`: the Flutch data service, when the run carries a Flutch tool-context token (agents run on the
 *   platform, or `configurable.toolContextToken`). The table is a scratch table of that run, gone a day after its
 *   last read; only the same run can read it.
 * - `local`: `@flutchai/datasets` with DuckDB on the local disk, when that package is installed. The table belongs to
 *   the tenant `scope` and the thread (or `run`) that saved it.
 * With neither, long results are only cut.
 *
 * ```ts
 * const offloader = createResultOffloader({ local: { scope: c => c?.configurable?.tenantId } });
 * const tools = [...withResultOffload(myTools, offloader), ...offloader.queryTools()];
 * ```
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { BaseMessage } from "@langchain/core/messages";
import { z } from "zod";

/** The tool that reads offloaded tables back. */
export const OFFLOAD_QUERY_TOOL = "dataset_query";
/** Where a tool message keeps the table its result was saved as. */
export const OFFLOADED_KWARG = "offloadedDataset";
/** The header the Flutch data service reads the run's context token from. */
export const FLUTCH_CONTEXT_HEADER = "x-flutch-context";

export interface OffloadedTable {
  id: string;
  name: string;
  rowCount: number;
  expiresAt?: string;
}

export interface ShapedToolResult {
  content: string;
  saved?: OffloadedTable;
  cut?: boolean;
}

/** What local offloading needs of `@flutchai/datasets` (loaded on demand; injectable for bundlers and tests). */
export interface DatasetsModule {
  localDatasetStore?: (dir?: string) => unknown;
  offloadLargeResults: (
    store: any,
    options: {
      tools: string[];
      boundTools: string[];
      wholeChars?: number;
      minRows?: number;
      previewRows?: number;
    }
  ) => {
    apply(
      ctx: any,
      tool: string,
      args: unknown,
      content: string
    ): Promise<{ content: string; saved?: any }>;
  };
  capToolResult?: (content: string, max: number) => string;
  datasetTools?: (options: any) => StructuredToolInterface[];
}

export interface OffloadLargeResultsOptions {
  /** Off: results pass as they are. Default on. */
  enabled?: boolean;
  /** Only these tools' results; default every tool but the dataset tools themselves. */
  tools?: string[];
  /** A result shorter than this stays whole. Default 2,500 characters. */
  wholeChars?: number;
  /** Fewer records than this stay in the text. Default 3. */
  minRows?: number;
  /** Records shown with the saved table. Default 5. */
  previewRows?: number;
  /** A long result that is no list of records is cut past this. Default 20,000 characters. */
  maxChars?: number;
  /**
   * The Flutch data service. Used when the run has a token: by default `configurable.toolContextToken` or
   * `configurable.context.toolContext`. `url` defaults to FLUTCH_DATA_SERVICE_URL. `false` turns it off.
   */
  service?:
    | {
        url?: string;
        token?: (config?: RunnableConfig) => string | undefined;
        fetch?: typeof fetch;
      }
    | false;
  /**
   * Local tables with `@flutchai/datasets` (DuckDB). `scope` is the tenant of a call (required: a call without one is
   * only cut); `run` who may read the table back (default the thread). `store` defaults to a local store in `dir`.
   */
  local?:
    | {
        scope: (config?: RunnableConfig) => string | undefined | null;
        run?: (config?: RunnableConfig) => string | undefined;
        store?: unknown;
        dir?: string;
        module?: DatasetsModule;
      }
    | false;
}

const DEFAULTS = {
  wholeChars: 2_500,
  minRows: 3,
  previewRows: 5,
  maxChars: 20_000,
};

function loadDatasets(): DatasetsModule | undefined {
  try {
    // Optional: present when the app installed @flutchai/datasets.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const root = require("@flutchai/datasets");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const results = require("@flutchai/datasets/results");
    let langchain: any = {};
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      langchain = require("@flutchai/datasets/langchain");
    } catch {
      /* query tool unavailable */
    }
    return { ...root, ...results, ...langchain };
  } catch {
    return undefined;
  }
}

/** A text cut to `max` characters keeping its start and its end, the cut said in the middle. */
export function cutLongResult(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor(max * 0.4);
  const head = max - tail;
  return (
    `${text.slice(0, head)}\n\n[Result cut at ${max} of ${text.length} characters to keep the conversation affordable: ` +
    `${text.length - max} characters left out here, the start above and the end below are whole. ` +
    `If you need more, query more narrowly (filters, fewer rows, a page).]\n\n${text.slice(text.length - tail)}`
  );
}

const tokenOf = (config?: RunnableConfig): string | undefined => {
  const c = config?.configurable as Record<string, any> | undefined;
  const t = c?.toolContextToken ?? c?.context?.toolContext;
  return typeof t === "string" && t ? t : undefined;
};

const threadOf = (config?: RunnableConfig): string | undefined => {
  const c = config?.configurable as Record<string, any> | undefined;
  const t = c?.thread_id ?? c?.context?.threadId;
  return t ? `thread:${String(t)}` : undefined;
};

export interface ResultOffloader {
  readonly enabled: boolean;
  /** The result for the model: as it is, the saved table's summary, or cut. Never throws. */
  shape(
    tool: string,
    content: string,
    args: unknown,
    config?: RunnableConfig
  ): Promise<ShapedToolResult>;
  /** The query tool to bind next to the agent's tools (local or service); empty when neither is set up. */
  queryTools(): StructuredToolInterface[];
}

/** Builds the offloader from its options. */
export function createResultOffloader(
  options: OffloadLargeResultsOptions = {}
): ResultOffloader {
  const enabled = options.enabled !== false;
  const o = { ...DEFAULTS, ...options };
  const only = options.tools ? new Set(options.tools) : undefined;
  const service =
    options.service === false
      ? undefined
      : {
          url: (
            options.service?.url ??
            process.env.FLUTCH_DATA_SERVICE_URL ??
            ""
          ).replace(/\/+$/, ""),
          token: options.service?.token ?? tokenOf,
          fetch:
            options.service?.fetch ?? ((input, init) => fetch(input, init)),
        };
  const local = options.local || undefined;
  let mod: DatasetsModule | undefined | null = local?.module;
  const datasets = (): DatasetsModule | undefined => {
    if (mod === undefined) mod = loadDatasets() ?? null;
    return mod ?? undefined;
  };
  let store: unknown = local?.store;
  const localStore = () => {
    if (!store) store = datasets()?.localDatasetStore?.(local?.dir);
    return store;
  };
  const runOf = (config?: RunnableConfig) =>
    local?.run?.(config) ?? threadOf(config);
  const cut = (content: string): ShapedToolResult => {
    const capped =
      datasets()?.capToolResult?.(content, o.maxChars) ??
      cutLongResult(content, o.maxChars);
    return capped === content ? { content } : { content: capped, cut: true };
  };

  const viaService = async (
    tool: string,
    content: string,
    args: unknown,
    token: string
  ): Promise<ShapedToolResult | undefined> => {
    try {
      const res = await service!.fetch(`${service!.url}/v1/results`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [FLUTCH_CONTEXT_HEADER]: token,
        },
        body: JSON.stringify({
          tool,
          args,
          content,
          wholeChars: o.wholeChars,
          maxChars: o.maxChars,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => undefined)) as
        | ShapedToolResult
        | undefined;
      return res.ok && typeof body?.content === "string" ? body : undefined;
    } catch {
      return undefined;
    }
  };

  const viaLocal = async (
    tool: string,
    content: string,
    args: unknown,
    config?: RunnableConfig
  ): Promise<ShapedToolResult | undefined> => {
    const m = datasets();
    const scope = local?.scope(config);
    const run = runOf(config);
    const s = localStore();
    if (!m || !s || !scope || !run) return undefined;
    try {
      const offloader = m.offloadLargeResults(s, {
        tools: [tool],
        boundTools: [OFFLOAD_QUERY_TOOL],
        wholeChars: o.wholeChars,
        minRows: o.minRows,
        previewRows: o.previewRows,
      });
      const out = await offloader.apply(
        {
          scope,
          access: { datasets: [], sub: run, write: true },
          origin: { by: "agent", sub: run },
        },
        tool,
        args,
        content
      );
      if (!out.saved) return undefined;
      return {
        content: out.content,
        saved: {
          id: out.saved.id,
          name: out.saved.name,
          rowCount: out.saved.rowCount,
          ...(out.saved.expiresAt ? { expiresAt: out.saved.expiresAt } : {}),
        },
      };
    } catch {
      return undefined;
    }
  };

  return {
    enabled,
    async shape(tool, content, args, config) {
      if (
        !enabled ||
        typeof content !== "string" ||
        content.length <= o.wholeChars ||
        tool.startsWith("dataset_") ||
        (only && !only.has(tool))
      )
        return { content };
      const token = service?.url ? service.token(config) : undefined;
      if (token) {
        const shaped = await viaService(tool, content, args, token);
        if (shaped) return shaped;
        return { content };
      }
      if (local) {
        const shaped = await viaLocal(tool, content, args, config);
        if (shaped) return shaped;
      }
      return cut(content);
    },
    queryTools() {
      if (!enabled) return [];
      const tools: StructuredToolInterface[] = [];
      if (local) {
        const m = datasets();
        const s = localStore();
        const local_ = local;
        if (m?.datasetTools && s)
          tools.push(
            ...m.datasetTools({
              stores: s,
              scope: (c: RunnableConfig | undefined) => local_.scope(c),
              access: (c: RunnableConfig | undefined) => ({
                datasets: [],
                sub: runOf(c),
                write: false,
              }),
              preset: [OFFLOAD_QUERY_TOOL],
            })
          );
      }
      if (!tools.length && service?.url)
        tools.push(serviceQueryTool(service.url, service.token, service.fetch));
      return tools;
    },
  };
}

/** `dataset_query` over the Flutch data service with the run's token. */
function serviceQueryTool(
  url: string,
  tokenFor: (config?: RunnableConfig) => string | undefined,
  fetchImpl: typeof fetch
): StructuredToolInterface {
  return new DynamicStructuredTool({
    name: OFFLOAD_QUERY_TOOL,
    description:
      "Read a saved dataset with SQL (DuckDB): SELECT … FROM <dataset name> WHERE … . Use it for the rest of a tool result that was saved as a dataset.",
    schema: z.object({
      queries: z
        .array(z.object({ sql: z.string().describe("One SELECT statement") }))
        .min(1)
        .max(5),
    }),
    func: async (input, _runManager, config) => {
      const token = tokenFor(config);
      if (!token) return "dataset_query needs a Flutch tool context.";
      try {
        const res = await fetchImpl(`${url}/v1/tools/${OFFLOAD_QUERY_TOOL}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [FLUTCH_CONTEXT_HEADER]: token,
          },
          body: JSON.stringify({ arguments: input }),
          signal: AbortSignal.timeout(30_000),
        });
        const body = (await res.json().catch(() => undefined)) as
          | { text?: string; error?: string }
          | undefined;
        return (
          body?.text ??
          body?.error ??
          "Datasets are unavailable right now; try again later."
        );
      } catch {
        return "Datasets are unavailable right now; try again later.";
      }
    },
  });
}

/**
 * LangChain tools whose results go through the offloader (for a prebuilt `ToolNode` / `createReactAgent`). Bind
 * `offloader.queryTools()` next to them so the model can read the saved tables.
 */
export function withResultOffload(
  tools: StructuredToolInterface[],
  offloader: ResultOffloader
): StructuredToolInterface[] {
  if (!offloader.enabled) return tools;
  return tools.map(t => {
    if (t.name.startsWith("dataset_")) return t;
    return new DynamicStructuredTool({
      name: t.name,
      description: t.description,
      schema: t.schema as any,
      func: async (input: Record<string, unknown>, _runManager, config) => {
        const raw = await t.invoke(input, config);
        const content =
          typeof raw === "string"
            ? raw
            : typeof (raw as any)?.content === "string"
              ? (raw as any).content
              : JSON.stringify(raw);
        return (await offloader.shape(t.name, content, input, config)).content;
      },
    });
  });
}

/** Whether a step of the current run (after the latest user message) saved a result as a table. */
export function offloadedThisRun(messages: BaseMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    const type = m?._getType?.() ?? m?.type;
    if (type === "human") return false;
    if (type === "tool" && m.additional_kwargs?.[OFFLOADED_KWARG]) return true;
  }
  return false;
}
