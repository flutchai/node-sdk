import { EventEmitter } from "events";
import { ActiveRuns, stopOnSignals, type ClosableApp } from "../core/shutdown";

class FakeResponse extends EventEmitter {
  statusCode = 200;
  body: unknown = null;
  headers: Record<string, string> = {};
  setHeader(name: string, value: string) {
    this.headers[name] = value;
    return this;
  }
  status(code: number) {
    this.statusCode = code;
    return this;
  }
  json(body: unknown) {
    this.body = body;
    return this;
  }
}

/** Runs the middleware on a request; true when it passed the request on. */
function pass(
  runs: ActiveRuns,
  method: string,
  path: string,
  res = new FakeResponse(),
  prefix?: string
): boolean {
  let passed = false;
  runs.middleware(prefix)({ method, path }, res, () => void (passed = true));
  return passed;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

describe("the runs in progress at a stop", () => {
  it("waits for the runs it has, takes no new ones, and still answers health and cancel", async () => {
    const runs = new ActiveRuns();
    const res = new FakeResponse();
    expect(pass(runs, "POST", "/stream", res)).toBe(true);
    expect(pass(runs, "GET", "/health")).toBe(true);
    expect(runs.count).toBe(1);
    let drained: boolean | null = null;
    const draining = runs.drain(10_000).then(d => (drained = d));
    const refused = new FakeResponse();
    expect(pass(runs, "POST", "/generate", refused)).toBe(false);
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["Retry-After"]).toBe("5");
    expect(pass(runs, "POST", "/cancel/r1")).toBe(true);
    expect(pass(runs, "POST", "/api/graph/ui/dispatch")).toBe(false);
    expect(pass(runs, "GET", "/health")).toBe(true);
    await new Promise(r => setTimeout(r, 5));
    expect(drained).toBeNull();
    res.emit("finish");
    res.emit("close");
    await draining;
    expect(drained).toBe(true);
    expect(runs.count).toBe(0);
  });

  it("waits for background work too, up to its bound", async () => {
    const runs = new ActiveRuns();
    void runs.track(new Promise(() => undefined));
    expect(await runs.drain(20)).toBe(false);
    const quick = new ActiveRuns();
    await quick.track(Promise.resolve(1));
    expect(await quick.drain(20)).toBe(true);
  });

  it("counts the run paths under the global prefix only", () => {
    const runs = new ActiveRuns();
    expect(pass(runs, "POST", "/api/v1/generate", undefined, "/api/v1/")).toBe(
      true
    );
    expect(runs.count).toBe(1);
    expect(pass(runs, "POST", "/generate", undefined, "api/v1")).toBe(true);
    expect(runs.count).toBe(1);
  });
});

describe("stopping on a signal", () => {
  it("waits for the runs, closes the app and then exits the process itself (PID 1 ignores a re-sent signal)", async () => {
    const steps: string[] = [];
    const runs = new ActiveRuns();
    const end = runs.begin();
    const app: ClosableApp = { close: async () => void steps.push("closed") };
    const signals = new EventEmitter();
    stopOnSignals(app, {
      drainMs: 10_000,
      runs,
      signals,
      exit: code => steps.push(`exit ${code}`),
    });

    signals.emit("SIGTERM");
    await flush();
    expect(steps).toEqual([]);
    expect(runs.draining).toBe(true);

    end();
    await flush();
    await flush();
    expect(steps).toEqual(["closed", "exit 0"]);
  });

  it("closes when the drain bound comes first", async () => {
    const steps: string[] = [];
    const runs = new ActiveRuns();
    runs.begin();
    const signals = new EventEmitter();
    stopOnSignals(
      { close: async () => void steps.push("closed") },
      { drainMs: 10, runs, signals, exit: code => steps.push(`exit ${code}`) }
    );

    signals.emit("SIGTERM");
    await new Promise(r => setTimeout(r, 30));
    expect(steps).toEqual(["closed", "exit 0"]);
  });

  it("stops once when SIGINT follows SIGTERM, and exits with 1 when the close fails", async () => {
    const exits: number[] = [];
    let closes = 0;
    const app: ClosableApp = {
      close: async () => {
        closes++;
        throw new Error("checkpointer");
      },
    };
    const signals = new EventEmitter();
    stopOnSignals(app, {
      runs: new ActiveRuns(),
      signals,
      exit: code => exits.push(code),
    });

    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await flush();
    await flush();

    expect(closes).toBe(1);
    expect(exits).toEqual([1]);
  });
});
