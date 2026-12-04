import { Logger } from "@nestjs/common";

/** What the middleware uses of an Express request and response. */
export interface RunRequest {
  method: string;
  path: string;
  /** The whole path: `path` is relative to where the middleware is mounted. */
  originalUrl?: string;
}
export interface RunResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown };
  on(event: "close" | "finish", listener: () => void): unknown;
}

const RUN_PATHS = ["generate", "stream", "callback", "api/graph/ui/dispatch"];

/**
 * The runs in progress, so a stopping pod can wait for them up to a bound below its termination grace period.
 * A run is a graph-starting HTTP request (counted by the middleware) or background work registered with `track`.
 */
export class ActiveRuns {
  private active = 0;
  private stopping = false;
  private readonly idle: Array<() => void> = [];

  get count(): number {
    return this.active;
  }

  get draining(): boolean {
    return this.stopping;
  }

  /** One run started: the function ends it (once). */
  begin(): () => void {
    this.active++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.active--;
      if (this.active === 0)
        for (const resolve of this.idle.splice(0)) resolve();
    };
  }

  /** Work that outlives its request, waited for by the stop like a request. */
  track<T>(work: Promise<T>): Promise<T> {
    const end = this.begin();
    return work.finally(end);
  }

  /** Stops taking new runs and waits for the active ones up to `maxMs`; false when the bound came first. */
  async drain(maxMs: number): Promise<boolean> {
    this.stopping = true;
    if (this.active === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      new Promise<true>(resolve => this.idle.push(() => resolve(true))),
      new Promise<false>(
        resolve => (timer = setTimeout(() => resolve(false), maxMs))
      ),
    ]);
    clearTimeout(timer);
    return done;
  }

  /**
   * Counts graph-starting requests (POST /generate, /stream, /callback, /api/graph/ui/dispatch, under `globalPrefix`
   * when there is one) until their response closes, and refuses them with 503 once stopping: the platform sends them
   * to another instance. Health checks, reads and a run's cancel are served to the end.
   */
  middleware(
    globalPrefix?: string
  ): (req: RunRequest, res: RunResponse, next: () => void) => void {
    const prefix = (globalPrefix ?? "").replace(/^\/+|\/+$/g, "");
    const runPath = new RegExp(
      `^/${prefix ? `${escape(prefix)}/` : ""}(${RUN_PATHS.map(escape).join("|")})/?$`
    );
    return (req, res, next) => {
      if (
        req.method !== "POST" ||
        !runPath.test((req.originalUrl ?? req.path).split("?")[0])
      )
        return next();
      if (this.stopping) {
        res.setHeader("Retry-After", "5");
        res
          .status(503)
          .json({
            success: false,
            error:
              "the graph service is stopping: send the run to another instance",
          });
        return;
      }
      const end = this.begin();
      res.on("close", end);
      res.on("finish", end);
      next();
    };
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The runs of this process; `bootstrap()` counts its graph requests here. */
export const activeRuns = new ActiveRuns();

/** Closing the app runs every module's destroy and shutdown hooks. */
export interface ClosableApp {
  close(): Promise<void>;
}

export interface SignalSource {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface StopOnSignalsOptions {
  /** Wait this long for the runs in progress before closing the app (0: don't wait). */
  drainMs?: number;
  /** The runs to wait for; `activeRuns` by default. */
  runs?: ActiveRuns;
  signals?: SignalSource;
  exit?: (code: number) => void;
}

const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/**
 * On SIGTERM / SIGINT: refuses new runs, waits for the ones in progress up to `drainMs`, closes the app (every module's
 * destroy and shutdown hooks), then exits the process itself.
 *
 * Not Nest's `enableShutdownHooks`: after the hooks it re-sends the signal expecting the default action, which the
 * kernel never applies to PID 1 in a container, so the process would live until SIGKILL. Exits even with handles still
 * open (database sockets).
 */
export function stopOnSignals(
  app: ClosableApp,
  options: StopOnSignalsOptions = {}
): void {
  const {
    drainMs = 0,
    runs = activeRuns,
    signals = process,
    exit = code => process.exit(code),
  } = options;
  const logger = new Logger("Shutdown");
  let stopping = false;
  const stop = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    if (runs.count)
      logger.log(
        `Stopping on ${signal}: waiting up to ${drainMs} ms for ${runs.count} run(s) in progress`
      );
    else logger.log(`Stopping on ${signal}`);
    const drained = await runs.drain(drainMs);
    if (!drained)
      logger.warn(
        `Stopping with ${runs.count} run(s) still in progress: the ${drainMs} ms bound came first`
      );
    let code = 0;
    try {
      await app.close();
    } catch (error) {
      code = 1;
      logger.error(`The app did not close cleanly: ${String(error)}`);
    }
    exit(code);
  };
  for (const signal of SIGNALS) signals.once(signal, () => void stop(signal));
}
