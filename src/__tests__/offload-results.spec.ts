import * as os from "os";
import * as path from "path";
import { promises as fs } from "fs";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import {
  createResultOffloader,
  cutLongResult,
  offloadedThisRun,
  OFFLOADED_KWARG,
  withResultOffload,
  type DatasetsModule,
} from "../tools/offload-results";
import { executeToolWithAttachments } from "../graph/attachment-tool-node";
import type { McpRuntimeHttpClient } from "../tools";

const records = (n: number) =>
  JSON.stringify({
    success: true,
    result: Array.from({ length: n }, (_, i) => ({
      id: `p${i}`,
      title: `Item ${i}`,
      price: 10 + i,
      note: "x".repeat(50),
    })),
  });

/** A fake data service: answers /v1/results and /v1/tools/dataset_query, records the calls. */
function fakeService() {
  const calls: Array<{ url: string; token: string; body: any }> = [];
  const fetchImpl = jest.fn(async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({
      url: String(url),
      token: init.headers["x-flutch-context"],
      body,
    });
    if (String(url).endsWith("/v1/results"))
      return new Response(
        JSON.stringify({
          content: `${body.tool} returned 80 records; they are saved as dataset t1 (ds_aaaaaaaaaaaa)`,
          saved: { id: "ds_aaaaaaaaaaaa", name: "t1", rowCount: 80 },
        })
      );
    return new Response(JSON.stringify({ text: "[80]", isError: false }));
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const runConfig = (token?: string) => ({
  configurable: {
    thread_id: "th1",
    ...(token ? { toolContextToken: token } : {}),
  },
});

describe("offloadLargeResults", () => {
  it("saves a big MCP result through the Flutch data service with the run's token", async () => {
    const svc = fakeService();
    const offloader = createResultOffloader({
      service: { url: "http://ds.test", fetch: svc.fetchImpl },
    });
    const out = await offloader.shape(
      "search_items",
      records(80),
      { q: "x" },
      runConfig("tok-1")
    );
    expect(out.saved?.rowCount).toBe(80);
    expect(out.content).toContain("saved as dataset t1");
    expect(svc.calls[0]).toMatchObject({
      url: "http://ds.test/v1/results",
      token: "tok-1",
      body: { tool: "search_items", args: { q: "x" } },
    });

    const [query] = offloader.queryTools();
    expect(query.name).toBe("dataset_query");
    const answer = await query.invoke(
      { queries: [{ sql: "SELECT count(*) FROM t1" }] },
      runConfig("tok-1")
    );
    expect(answer).toBe("[80]");
    expect(svc.calls[1]).toMatchObject({
      url: "http://ds.test/v1/tools/dataset_query",
      token: "tok-1",
    });
  });

  it("leaves small results, dataset tools and other tools' results unchanged", async () => {
    const svc = fakeService();
    const offloader = createResultOffloader({
      tools: ["search_items"],
      service: { url: "http://ds.test", fetch: svc.fetchImpl },
    });
    const small = '{"result":[{"a":1}]}';
    expect(
      await offloader.shape("search_items", small, {}, runConfig("t"))
    ).toEqual({ content: small });
    const big = records(80);
    expect(
      (await offloader.shape("dataset_query", big, {}, runConfig("t"))).content
    ).toBe(big);
    expect(
      (await offloader.shape("other_tool", big, {}, runConfig("t"))).content
    ).toBe(big);
    expect(svc.calls).toHaveLength(0);
  });

  it("cuts a long result keeping start and end when there is nowhere to save it", async () => {
    const offloader = createResultOffloader({
      service: false,
      maxChars: 3_000,
    });
    const text = `START${"a".repeat(10_000)}END`;
    const out = await offloader.shape("fetch_page", text, {}, runConfig());
    expect(out.cut).toBe(true);
    expect(out.content.startsWith("START")).toBe(true);
    expect(out.content.endsWith("END")).toBe(true);
    expect(cutLongResult("short", 10)).toBe("short");
  });

  it("does nothing when turned off", async () => {
    const offloader = createResultOffloader({ enabled: false });
    const big = records(80);
    expect((await offloader.shape("t", big, {}, runConfig("x"))).content).toBe(
      big
    );
    expect(offloader.queryTools()).toEqual([]);
  });

  it("keeps local tables per tenant and thread (fake datasets module)", async () => {
    const saved: any[] = [];
    const module: DatasetsModule = {
      offloadLargeResults: (_store, opts) => ({
        async apply(ctx, tool, _args, content) {
          saved.push({ ctx, tool, opts });
          return {
            content: `${tool} saved`,
            saved: { id: "ds_bbbbbbbbbbbb", name: "x", rowCount: 80 },
          };
        },
      }),
    };
    const offloader = createResultOffloader({
      service: false,
      local: {
        scope: c => (c?.configurable as any)?.tenantId,
        store: {},
        module,
      },
    });
    const out = await offloader.shape(
      "search_items",
      records(80),
      {},
      {
        configurable: { tenantId: "acme", thread_id: "t9" },
      }
    );
    expect(out.saved?.id).toBe("ds_bbbbbbbbbbbb");
    expect(saved[0].ctx).toMatchObject({
      scope: "acme",
      access: { datasets: [], sub: "thread:t9" },
    });
    // No tenant: never saved, only cut.
    const none = await offloader.shape(
      "search_items",
      records(80),
      {},
      {
        configurable: { thread_id: "t9" },
      }
    );
    expect(none.saved).toBeUndefined();
    expect(saved).toHaveLength(1);
  });

  it("wraps LangChain tools and marks the run for binding dataset_query", async () => {
    const svc = fakeService();
    const offloader = createResultOffloader({
      service: { url: "http://ds.test", fetch: svc.fetchImpl },
    });
    const search = new DynamicStructuredTool({
      name: "search_items",
      description: "search",
      schema: z.object({ q: z.string() }),
      func: async () => records(80),
    });
    const [wrapped] = withResultOffload([search], offloader);
    const text = await wrapped.invoke({ q: "a" }, runConfig("tok"));
    expect(text).toContain("saved as dataset t1");

    const marked = new ToolMessage({
      content: "x",
      tool_call_id: "1",
      additional_kwargs: { [OFFLOADED_KWARG]: { id: "ds_aaaaaaaaaaaa" } },
    });
    expect(offloadedThisRun([new HumanMessage("q"), marked])).toBe(true);
    expect(
      offloadedThisRun([
        new HumanMessage("q"),
        marked,
        new AIMessage("a"),
        new HumanMessage("next"),
      ])
    ).toBe(false);
  });

  it("is an option of executeToolWithAttachments", async () => {
    const svc = fakeService();
    const mcpClient = {
      executeToolWithEvents: jest.fn().mockResolvedValue({
        content: records(80),
        success: true,
        rawResult: {},
      }),
    } as unknown as McpRuntimeHttpClient;
    const out = await executeToolWithAttachments({
      toolCall: { id: "c1", name: "search_items", args: {} },
      mcpClient,
      enrichedArgs: {},
      executionContext: {},
      config: runConfig("tok"),
      attachments: {},
      offloadLargeResults: {
        service: { url: "http://ds.test", fetch: svc.fetchImpl },
      },
    });
    expect(out.attachment).toBeUndefined();
    expect(out.toolMessage.content).toContain("saved as dataset t1");
    expect(out.toolMessage.additional_kwargs[OFFLOADED_KWARG]).toMatchObject({
      rowCount: 80,
    });
  });
});

/**
 * With the real @flutchai/datasets (DuckDB): set FLUTCH_DATASETS_PATH to the package's directory (built `dist`).
 */
const DATASETS = process.env.FLUTCH_DATASETS_PATH;
(DATASETS ? describe : describe.skip)(
  "offloadLargeResults with local @flutchai/datasets",
  () => {
    let dir: string;
    beforeAll(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "sdk-offload-"));
    });
    afterAll(() => fs.rm(dir, { recursive: true, force: true }));

    it("saves the rows as a table the same thread reads with SQL, and no other thread or tenant", async () => {
      const module: DatasetsModule = {
        ...require(path.join(DATASETS!, "dist/index.js")),
        ...require(path.join(DATASETS!, "dist/results/index.js")),
        ...require(path.join(DATASETS!, "dist/langchain/index.js")),
      };
      const offloader = createResultOffloader({
        service: false,
        local: {
          scope: c => (c?.configurable as any)?.tenantId,
          dir,
          module,
        },
      });
      const cfg = (tenantId: string, thread: string) => ({
        configurable: { tenantId, thread_id: thread },
      });
      const out = await offloader.shape(
        "search_items",
        records(80),
        {},
        cfg("acme", "t1")
      );
      expect(out.saved?.rowCount).toBe(80);
      expect(out.content).toContain("first 5:");
      const [query] = offloader.queryTools();
      const sql = {
        queries: [{ sql: `SELECT count(*) AS n FROM ${out.saved!.name}` }],
      };
      const same = String(await query.invoke(sql, cfg("acme", "t1")));
      expect(same).toContain("80");
      const otherThread = String(await query.invoke(sql, cfg("acme", "t2")));
      expect(otherThread).toMatch(/No dataset|not available|failed/i);
      const otherTenant = String(await query.invoke(sql, cfg("globex", "t1")));
      expect(otherTenant).toMatch(/No dataset|not available|failed/i);
    }, 60_000);
  }
);
