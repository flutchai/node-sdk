import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { IGraphEngine } from "../../core";
import type { GraphRunOptions } from "../../graph/abstract-graph.builder";
import {
  compactThreadInput,
  threadCompactSettingsOf,
} from "../../graph/thread-compaction";
import type { ModelInitializer } from "../../models/model.initializer";
import type { SummaryModel } from "../../messages/auto-compact";
import { EventProcessor } from "./event-processor.utils";
import { ConfigService } from "@nestjs/config";
import { clearAttachmentDataStore } from "../../graph/attachment-tool-node";
import { withFlutchContext, FlutchContext } from "../../models/flutch-context";

/** When a run writes checkpoints — LangGraph's `durability`. */
export type CheckpointDurability = "exit" | "async" | "sync";

export interface LangGraphEngineOptions {
  /** Applied to every run whose config does not set its own `durability`. */
  durability?: CheckpointDurability;
}

/**
 * Graph engine implemented using LangGraph.js
 */

process.setMaxListeners(0);
@Injectable()
export class LangGraphEngine implements IGraphEngine {
  private readonly logger = new Logger(LangGraphEngine.name);

  constructor(
    private readonly eventProcessor: EventProcessor,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly options: LangGraphEngineOptions = {}
  ) {
    if (!eventProcessor) {
      this.logger.error("EventProcessor is undefined/null!");
    }
  }

  private summaryModels?: ModelInitializer;

  /** Token cap of the summary the auto-compaction asks for. */
  private static readonly SUMMARY_MAX_TOKENS = 8000;

  /**
   * The input with the thread's history compacted in front of it when the agent's auto-compaction calls for it
   * (see compactThreadInput); the input as it is otherwise, and when compaction fails — the run goes on with the
   * whole history.
   */
  private async compactInput(
    graph: any,
    input: any,
    preparedPayload: any,
    options?: GraphRunOptions
  ): Promise<any> {
    const config = preparedPayload.config ?? {};
    const settings = threadCompactSettingsOf(config);
    if (!settings || !options?.compaction) return input;
    const onError = (error: unknown) =>
      this.logger.warn({
        message: "Auto-compaction failed, history kept",
        threadId: this.extractThreadId(preparedPayload),
        error: error instanceof Error ? error.message : String(error),
      });
    try {
      const compacted = await compactThreadInput(graph, input, config, {
        ...options.compaction,
        settings,
        createModel: modelId => this.summaryModel(modelId),
        onError,
      });
      if (!compacted) return input;
      this.logger.log({
        message: "Thread history auto-compacted",
        threadId: this.extractThreadId(preparedPayload),
        summarizedMessages: compacted.result.summarizedMessages,
        tokensBefore: compacted.result.tokensBefore,
        tokensAfter: compacted.result.tokensAfter,
      });
      return compacted.input;
    } catch (error) {
      onError(error);
      return input;
    }
  }

  private async summaryModel(modelId: string): Promise<SummaryModel> {
    if (!this.summaryModels) {
      // Loaded on first use: the initializer pulls every provider's client.
      const { ModelInitializer } =
        await import("../../models/model.initializer");
      this.summaryModels = new ModelInitializer();
    }
    return (await this.summaryModels.initializeChatModel({
      modelId,
      maxTokens: LangGraphEngine.SUMMARY_MAX_TOKENS,
    })) as SummaryModel;
  }

  /** Run options a payload's config may override. */
  private runDefaults(): { durability?: CheckpointDurability } {
    return this.options.durability
      ? { durability: this.options.durability }
      : {};
  }

  /**
   * Deserialize input recursively
   * Handles serialized LangChain objects at any level of nesting
   */
  private async deserializeInput(input: any): Promise<any> {
    const { load } = await import("@langchain/core/load");

    // Helper function to deserialize a single value
    const deserializeValue = async (value: any): Promise<any> => {
      // Case 1: Value is a serialized LangChain object (has lc property)
      if (value && typeof value === "object" && "lc" in value) {
        try {
          const deserialized = await load(JSON.stringify(value));
          this.logger.debug({
            message: "Deserialized LangChain object",
            type: deserialized.constructor?.name,
          });
          return deserialized;
        } catch (error) {
          this.logger.warn({
            message: "Failed to deserialize LangChain object",
            error: error.message,
          });
          return value;
        }
      }

      // Case 2: Value is an array - deserialize each element
      if (Array.isArray(value)) {
        return await Promise.all(value.map(item => deserializeValue(item)));
      }

      // Case 3: Value is a plain object - deserialize each property
      if (value && typeof value === "object" && value.constructor === Object) {
        const result: any = {};
        for (const [key, val] of Object.entries(value)) {
          result[key] = await deserializeValue(val);
        }
        return result;
      }

      // Case 4: Primitive value - return as is
      return value;
    };

    // Start recursive deserialization from the root
    return await deserializeValue(input);
  }

  /**
   * Method to invoke LangGraph
   */
  async invokeGraph(
    graph: any,
    preparedPayload: any,
    signal?: AbortSignal,
    options?: GraphRunOptions
  ): Promise<any> {
    return withFlutchContext(
      this.extractFlutchContext(preparedPayload),
      async () => {
        this.logger.debug("invokeGraph preparedPayload", preparedPayload);

        // Add abort signal to configuration
        if (signal) {
          preparedPayload.signal = signal;
          this.logger.debug(
            "[ENGINE] Signal assigned to preparedPayload.signal"
          );
        }

        const input = await this.compactInput(
          graph,
          await this.deserializeInput(preparedPayload.input || {}),
          preparedPayload,
          options
        );

        try {
          const result = await graph.invoke(input, {
            ...this.runDefaults(),
            ...preparedPayload.config,
            signal: preparedPayload.signal,
          });

          // Transform the result
          return this.processGraphResult(result);
        } finally {
          // Clean up in-memory attachment data for this thread
          const threadId = this.extractThreadId(preparedPayload);
          if (threadId) {
            clearAttachmentDataStore(threadId);
            this.logger.debug(
              `[ENGINE] Cleared attachment data store for thread: ${threadId}`
            );
          }
        }
      }
    );
  }

  async streamGraph(
    graph: any,
    preparedPayload: any,
    onPartial: (chunk: string) => void,
    signal?: AbortSignal,
    options?: GraphRunOptions
  ): Promise<any> {
    return withFlutchContext(this.extractFlutchContext(preparedPayload), () =>
      this.streamGraphInner(graph, preparedPayload, onPartial, signal, options)
    );
  }

  private async streamGraphInner(
    graph: any,
    preparedPayload: any,
    onPartial: (chunk: string) => void,
    signal?: AbortSignal,
    options?: GraphRunOptions
  ): Promise<any> {
    // Create accumulator BEFORE try block to ensure it's available in finally
    const acc = this.eventProcessor.createAccumulator();
    let streamError: Error | null = null;

    this.logger.debug({
      message: "[ENGINE] streamGraph called",
      hasSignal: !!signal,
      signalType: signal?.constructor?.name,
      hasAborted: signal?.aborted,
    });

    try {
      if (signal) {
        preparedPayload.signal = signal;
        this.logger.debug("[ENGINE] Signal assigned to preparedPayload.signal");
      }

      const input = await this.compactInput(
        graph,
        await this.deserializeInput(preparedPayload.input || {}),
        preparedPayload,
        options
      );

      const eventStream = await graph.streamEvents(input, {
        ...this.runDefaults(),
        ...preparedPayload.config,
        signal: preparedPayload.signal, // Include abort signal
        version: "v2", // Important for correct operation
      });

      // Process the event stream
      for await (const event of eventStream) {
        try {
          this.eventProcessor.processEvent(acc, event, onPartial);
        } catch (error) {
          this.logger.warn(
            `[STREAM-EVENT-ERROR] Error processing event: ${error.message}`
          );
        }
      }
    } catch (error) {
      // Capture error but don't throw yet - we need to send trace first
      streamError = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `[STREAM-ERROR] Error in streamGraph: ${streamError.message}`
      );
      this.logger.error(`[STREAM-ERROR] Stack trace: ${streamError.stack}`);
    } finally {
      // ALWAYS try to send trace events, even if graph failed
      // This ensures we capture metrics for billing even on errors
      await this.sendTraceFromAccumulator(acc, preparedPayload, streamError);

      // Clean up in-memory attachment data for this thread
      const threadId = this.extractThreadId(preparedPayload);
      if (threadId) {
        clearAttachmentDataStore(threadId);
        this.logger.debug(
          `[ENGINE] Cleared attachment data store for thread: ${threadId}`
        );
      }
    }

    // Get final result from accumulator
    const { content, trace } = this.eventProcessor.getResult(acc);

    this.logger.debug("[STREAM-RESULT] Got result from EventProcessor", {
      hasContent: !!content,
      hasContext: !!preparedPayload.configurable?.context,
      hasTrace: !!trace,
      traceEvents: trace?.events?.length || 0,
      hadError: !!streamError,
    });

    // A graph that ran out of steps after writing its answer has answered:
    // the user already saw the text streamed. Throwing here made the caller
    // retry the run, which resumed from the checkpoint and stored only its
    // last step (the buttons) as the answer.
    if (streamError && isRecursionLimit(streamError) && content?.text?.trim()) {
      this.logger.warn(
        `[STREAM-ERROR] Recursion limit reached after the answer was written; returning the answer`
      );
      return content;
    }

    // Re-throw the error after sending trace
    if (streamError) {
      throw streamError;
    }

    return content;
  }

  /**
   * Extract trace from accumulator and send to backend webhook
   * Called in finally block to ensure trace is sent even on errors
   */
  private async sendTraceFromAccumulator(
    acc: ReturnType<EventProcessor["createAccumulator"]>,
    preparedPayload: any,
    error: Error | null
  ): Promise<void> {
    try {
      const { trace } = this.eventProcessor.getResult(acc);

      // Context lives under `preparedPayload.config.configurable.context` per
      // IGraphRequestPayload, but some call sites historically passed the inner
      // config object directly — accept both shapes.
      const context =
        preparedPayload.config?.configurable?.context ||
        preparedPayload.configurable?.context;

      if (trace && trace.events.length > 0 && context) {
        this.logger.debug("[TRACE-WEBHOOK] Sending trace events batch", {
          messageId: context.messageId,
          totalEvents: trace.totalEvents,
          eventsArrayLength: trace.events.length,
          firstEventType: trace.events[0]?.type,
          hadError: !!error,
          errorMessage: error?.message,
        });

        // Send trace events batch to TimeSeries collection
        await this.sendTraceEventsBatch({
          messageId: context.messageId || "unknown",
          threadId: context.threadId || "unknown",
          userId: context.userId || "unknown",
          agentId: context.agentId || "unknown",
          companyId: context.companyId || "unknown",
          events: trace.events,
          messages: trace.messages,
          totalEvents: trace.totalEvents,
          startedAt: trace.startedAt,
          completedAt: trace.completedAt || Date.now(),
          durationMs: trace.durationMs || Date.now() - trace.startedAt,
          status: error ? "error" : "success",
          error: error
            ? { message: error.message, name: error.name }
            : undefined,
        });
      } else {
        this.logger.debug("[TRACE-WEBHOOK] Skipping webhook", {
          hasTrace: !!trace,
          traceEvents: trace?.events?.length || 0,
          hasContext: !!context,
          contextKeys: context ? Object.keys(context) : [],
          hadError: !!error,
        });
      }
    } catch (webhookError) {
      // Don't throw - webhook failure shouldn't mask the original error
      this.logger.error(
        "[TRACE-WEBHOOK] Failed to send trace in finally block",
        {
          error:
            webhookError instanceof Error
              ? webhookError.message
              : String(webhookError),
          originalError: error?.message,
        }
      );
    }
  }

  /**
   * Send usage metrics to backend webhook
   */
  private async sendMetricsWebhook(payload: {
    messageId: string;
    threadId: string;
    userId: string;
    agentId: string;
    companyId: string;
    metrics: any;
  }): Promise<void> {
    try {
      const backendUrl =
        this.configService?.get<string>("API_URL") || "http://amelie-service";
      const internalToken =
        this.configService?.get<string>("INTERNAL_API_TOKEN");

      if (!internalToken) {
        this.logger.warn(
          "[METRICS-WEBHOOK] INTERNAL_API_TOKEN not configured, skipping webhook"
        );
        return;
      }

      const webhookUrl = `${backendUrl}/internal/usage/metrics`;

      this.logger.debug("[METRICS-WEBHOOK] Sending metrics to backend", {
        url: webhookUrl,
        messageId: payload.messageId,
        modelCallsCount: payload.metrics.modelCalls.length,
      });

      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-token": internalToken,
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error(
          `Webhook failed with status ${response.status}: ${response.statusText}`
        );
      }

      this.logger.log("✅ Metrics webhook sent successfully", {
        messageId: payload.messageId,
        modelCallsCount: payload.metrics.modelCalls.length,
      });
    } catch (error) {
      this.logger.error("[METRICS-WEBHOOK] Failed to send metrics webhook", {
        error: error.message,
        messageId: payload.messageId,
      });
      // Don't throw - metrics webhook failure shouldn't break graph execution
    }
  }

  private async sendTraceEventsBatch(payload: {
    messageId: string;
    threadId: string;
    userId: string;
    agentId: string;
    companyId: string;
    events: any[];
    messages: Record<string, unknown>;
    totalEvents: number;
    startedAt: number;
    completedAt: number;
    durationMs: number;
    status?: "success" | "error";
    error?: { message: string; name: string };
  }): Promise<void> {
    try {
      const backendUrl =
        this.configService?.get<string>("API_URL") || "http://amelie-service";
      const internalToken =
        this.configService?.get<string>("INTERNAL_API_TOKEN");

      if (!internalToken) {
        this.logger.warn(
          "[TRACE-EVENTS-BATCH] INTERNAL_API_TOKEN not configured, skipping batch webhook"
        );
        return;
      }

      const webhookUrl = `${backendUrl}/internal/usage/trace-events/batch`;

      // Transform events to batch format
      const batchPayload = {
        messageId: payload.messageId,
        threadId: payload.threadId,
        userId: payload.userId,
        agentId: payload.agentId,
        companyId: payload.companyId,
        totalEvents: payload.totalEvents,
        startedAt: payload.startedAt,
        completedAt: payload.completedAt,
        durationMs: payload.durationMs,
        status: payload.status || "success",
        error: payload.error,
        messages: payload.messages,
        events: payload.events.map(event => ({
          timestamp: event.timestamp
            ? new Date(event.timestamp).toISOString()
            : new Date().toISOString(),
          meta: {
            messageId: payload.messageId,
            threadId: payload.threadId,
            userId: payload.userId,
            agentId: payload.agentId,
            companyId: payload.companyId,
            type: event.type,
            nodeName: event.nodeName,
            channel: event.channel,
          },
          event: event,
        })),
      };

      this.logger.debug("[TRACE-EVENTS-BATCH] Sending batch to backend", {
        url: webhookUrl,
        messageId: payload.messageId,
        eventsCount: batchPayload.events.length,
      });

      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-token": internalToken,
        },
        body: JSON.stringify(batchPayload),
      });

      if (!response.ok) {
        const responseText = await response.text();
        throw new Error(
          `Batch webhook failed with status ${response.status}: ${responseText}`
        );
      }

      const responseData = await response.json();

      this.logger.log("✅ Trace events batch sent successfully", {
        messageId: payload.messageId,
        sent: batchPayload.events.length,
        stored: responseData.stored,
      });
    } catch (error) {
      this.logger.error("[TRACE-EVENTS-BATCH] Failed to send batch webhook", {
        error: error instanceof Error ? error.message : String(error),
        messageId: payload.messageId,
        eventsCount: payload.events.length,
      });
      // Don't throw - batch webhook failure shouldn't break graph execution
    }
  }

  /**
   * Extract threadId from payload (used for attachment store cleanup)
   */
  private extractThreadId(preparedPayload: any): string | undefined {
    return (
      preparedPayload.configurable?.thread_id ||
      preparedPayload.configurable?.context?.threadId ||
      preparedPayload.config?.configurable?.thread_id ||
      preparedPayload.config?.configurable?.context?.threadId ||
      undefined
    );
  }

  /**
   * Extract Flutch billing/attribution context from the prepared payload.
   *
   * Read by `flutchFetch` (in node-sdk/src/models/flutch-context.ts) to
   * attach X-Flutch-* headers to every router-bound LLM call made during
   * this graph run.
   */
  private extractFlutchContext(preparedPayload: any): FlutchContext {
    const ctx =
      preparedPayload?.config?.configurable?.context ||
      preparedPayload?.configurable?.context ||
      {};
    return {
      messageId: ctx.messageId,
      threadId:
        ctx.threadId || preparedPayload?.config?.configurable?.thread_id,
      agentId: ctx.agentId,
      userId: ctx.userId,
    };
  }

  /**
   * Process graph execution result
   */
  private processGraphResult(result: any): any {
    return {
      text: result.text ?? lastAiText(result.messages),
      attachments: result.attachments,
      metadata: {
        ...result.metadata,
        usageMetrics: result?.usageRecorder,
      },
    };
  }
}

/** LangGraph's error for a run that hit `recursionLimit`. */
function isRecursionLimit(error: Error): boolean {
  return (
    error.name === "GraphRecursionError" ||
    /Recursion limit of \d+ reached/.test(error.message)
  );
}

/**
 * The text of the last AI message in a `messages` channel: the answer of a
 * graph whose state has no `text` channel, such as one on MessagesAnnotation.
 */
function lastAiText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const type =
      typeof message?._getType === "function"
        ? message._getType()
        : (message?.type ?? message?.role);
    if (type !== "ai" && type !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content))
      return content
        .map(part => (typeof part === "string" ? part : (part?.text ?? "")))
        .join("");
    return undefined;
  }
  return undefined;
}
