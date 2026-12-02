/**
 * Attachment-aware tool execution for LangGraph nodes.
 *
 * Solves the problem of large tool results (e.g. PG query → thousands of rows)
 * polluting LLM context. When a tool result exceeds the configured threshold,
 * the full data is stored in state.attachments and LLM sees only a summary.
 *
 * When a subsequent tool (e.g. pandas) needs the data, it's auto-injected
 * from state.attachments into the tool's configured data argument.
 *
 * Usage in graph builders:
 * ```typescript
 * import { executeToolWithAttachments, DEFAULT_ATTACHMENT_THRESHOLD } from "@flutchai/flutch-sdk";
 *
 * // In your executeToolsNode:
 * const result = await executeToolWithAttachments({
 *   toolCall,
 *   mcpClient: this.mcpClient,
 *   enrichedArgs,
 *   executionContext,
 *   config,
 *   attachments: state.attachments,
 *   logger: this.logger,
 *   // Optional: customize behavior
 *   threshold: 8000,
 *   injectIntoArg: "input",
 *   sourceAttachmentId: "call_abc123",
 * });
 * // result.toolMessage — ToolMessage for state.messages
 * // result.attachment — IGraphAttachment | undefined for state.attachments
 * ```
 */

import { ToolMessage } from "@langchain/core/messages";
import { RunnableConfig } from "@langchain/core/runnables";
import { IGraphAttachment, McpRuntimeHttpClient } from "../tools";
import { createGraphAttachment } from "../tools/attachment-summary";
import {
  createResultOffloader,
  OFFLOADED_KWARG,
  type OffloadLargeResultsOptions,
  type ResultOffloader,
} from "../tools/offload-results";

/** Default threshold in characters. Can be overridden per-call or via env. */
export const DEFAULT_ATTACHMENT_THRESHOLD =
  Number(process.env.ATTACHMENT_THRESHOLD) || 4000;

/**
 * In-memory store for large attachment data, scoped by threadId.
 * Keeps data out of graph state to avoid MongoDB 16MB checkpoint limit.
 * Graph state only stores metadata (summary, toolName, etc.).
 * Data is retrieved from here during auto-injection.
 *
 * Each thread (graph execution) gets its own isolated Map to prevent
 * data leaks between concurrent requests. Cleanup removes only that
 * thread's data when execution completes.
 */
const attachmentDataStore = new Map<string, Map<string, any>>();

/** Auto-cleanup timers per thread (safety net if clearAttachmentDataStore is not called) */
const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Max time to keep thread data before auto-cleanup (10 minutes) */
const AUTO_CLEANUP_MS = 10 * 60 * 1000;

/** Store data for a given attachment key, scoped to threadId */
export function storeAttachmentData(
  key: string,
  data: any,
  threadId?: string
): void {
  const scope = threadId || "__global__";
  let threadStore = attachmentDataStore.get(scope);
  if (!threadStore) {
    threadStore = new Map();
    attachmentDataStore.set(scope, threadStore);
  }
  threadStore.set(key, data);

  // Reset the safety-net auto-cleanup timer on every store call.
  // This ensures the 10-minute window starts from the last write,
  // and avoids stale timers cleaning up data prematurely.
  const existingTimer = cleanupTimers.get(scope);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }
  const timer = setTimeout(() => {
    attachmentDataStore.delete(scope);
    cleanupTimers.delete(scope);
  }, AUTO_CLEANUP_MS);
  if (timer.unref) timer.unref();
  cleanupTimers.set(scope, timer);
}

/** Retrieve data for a given attachment key, scoped to threadId */
export function getAttachmentData(
  key: string,
  threadId?: string
): any | undefined {
  const scope = threadId || "__global__";
  return attachmentDataStore.get(scope)?.get(key);
}

/**
 * Clear stored data for a specific thread (call after graph execution completes).
 * If no threadId is provided, clears all data (backward compatibility).
 */
export function clearAttachmentDataStore(threadId?: string): void {
  if (threadId) {
    attachmentDataStore.delete(threadId);
    const timer = cleanupTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      cleanupTimers.delete(threadId);
    }
  } else {
    attachmentDataStore.clear();
    for (const timer of cleanupTimers.values()) {
      clearTimeout(timer);
    }
    cleanupTimers.clear();
  }
}

export interface ExecuteToolWithAttachmentsParams {
  toolCall: {
    id: string;
    name: string;
    args: Record<string, any>;
  };
  mcpClient: McpRuntimeHttpClient;
  enrichedArgs: Record<string, any>;
  executionContext: Record<string, any>;
  config?: RunnableConfig;
  /** Current state.attachments — used for auto-injection */
  attachments: Record<string, IGraphAttachment>;
  logger?: {
    log: (message: any, ...args: any[]) => void;
    warn: (message: any, ...args: any[]) => void;
    debug: (message: any, ...args: any[]) => void;
  };
  /**
   * Threshold in characters for storing result as attachment.
   * Defaults to DEFAULT_ATTACHMENT_THRESHOLD (env or 4000).
   */
  threshold?: number;
  /**
   * Name of the argument to inject data into.
   * Defaults to "data". Set to different value if your tool expects
   * a different argument name (e.g., "input", "rows", "content").
   */
  injectIntoArg?: string;
  /**
   * Specific attachment ID to inject from. If not provided, injects the
   * most recent attachment. Use this when LLM explicitly references
   * a specific previous tool call.
   */
  sourceAttachmentId?: string;
  /**
   * Thread ID for scoping in-memory attachment data store.
   * Isolates data between concurrent graph executions.
   * Extract from config.configurable.thread_id or config.configurable.context.threadId.
   */
  threadId?: string;
  /**
   * Tool schema with input properties. Used to validate if the tool
   * actually accepts the injectIntoArg parameter before auto-injection.
   * If not provided, falls back to previous behavior: inject whenever the
   * data arg is absent (no schema validation).
   */
  toolSchema?: {
    properties?: Record<string, any>;
    required?: string[];
  };
  /**
   * Inline per-tenant streamable-http MCP server configs, forwarded to
   * mcp-runtime so a tool not in the static boot registry can be resolved.
   */
  mcpServers?: Record<string, any>[];
  /**
   * Keep big results out of the context as queryable tables instead of in-memory attachments: a long list of
   * records is saved as a table (Flutch data service or local `@flutchai/datasets`) and the model gets its columns,
   * row count and first rows; other long results are cut keeping start and end. Bind `offloader.queryTools()` for
   * the run when `offloadedThisRun(messages)` is true. Pass a `createResultOffloader(...)` to reuse one per graph.
   */
  offloadLargeResults?: ResultOffloader | OffloadLargeResultsOptions;
}

export interface ExecuteToolWithAttachmentsResult {
  toolMessage: ToolMessage;
  /** Set if result exceeded threshold — merge into state.attachments */
  attachment?: { key: string; value: IGraphAttachment };
}

/**
 * Execute a tool with attachment support:
 * 1. Auto-inject data from attachments if tool's data arg is missing
 * 2. After execution, check result size
 * 3. If large → store as attachment, put summary in ToolMessage
 * 4. If small → normal ToolMessage
 * 5. On any error → fallback to standard behavior
 */
export async function executeToolWithAttachments(
  params: ExecuteToolWithAttachmentsParams
): Promise<ExecuteToolWithAttachmentsResult> {
  const {
    toolCall,
    mcpClient,
    enrichedArgs,
    executionContext,
    config,
    attachments,
    logger,
    threshold = DEFAULT_ATTACHMENT_THRESHOLD,
    injectIntoArg = "data",
    sourceAttachmentId,
    threadId,
    toolSchema,
    mcpServers,
  } = params;

  // Step 1: Auto-injection
  // If the configured data arg is missing/undefined and we have attachments — inject.
  const argsWithInjection = { ...enrichedArgs };

  try {
    if (
      shouldInjectData(
        argsWithInjection,
        attachments,
        injectIntoArg,
        toolSchema
      )
    ) {
      const attachment = sourceAttachmentId
        ? attachments[sourceAttachmentId]
        : getLatestAttachment(attachments);

      if (attachment) {
        // Try in-memory store first (data is kept out of graph state)
        // Fall back to attachment.data for backward compatibility
        const attachmentKey = sourceAttachmentId || attachment.toolCallId;
        const storedData = getAttachmentData(attachmentKey, threadId);
        const data = storedData !== undefined ? storedData : attachment.data;

        if (data != null) {
          argsWithInjection[injectIntoArg] =
            typeof data === "string" ? data : JSON.stringify(data);
          logger?.debug(
            `[Attachment] Auto-injected data from attachment "${attachment.toolCallId}" into ${toolCall.name}.${injectIntoArg} (source: ${storedData !== undefined ? "memory" : "state"})`
          );
        }
      }
    }
  } catch (e) {
    // Fallback: don't inject, proceed with original args
    logger?.warn(`[Attachment] Auto-injection failed: ${e}`);
  }

  // Step 2: Execute tool
  const { content, success, rawResult } = await mcpClient.executeToolWithEvents(
    toolCall.id,
    toolCall.name,
    argsWithInjection,
    executionContext,
    config,
    mcpServers
  );

  // Step 3a: big results as queryable tables
  if (params.offloadLargeResults) {
    const offloader =
      "shape" in params.offloadLargeResults
        ? (params.offloadLargeResults as ResultOffloader)
        : createResultOffloader(params.offloadLargeResults);
    if (offloader.enabled && success) {
      const shaped = await offloader.shape(
        toolCall.name,
        content,
        argsWithInjection,
        config
      );
      return {
        toolMessage: new ToolMessage({
          content: shaped.content,
          tool_call_id: toolCall.id,
          name: toolCall.name,
          ...(shaped.saved
            ? { additional_kwargs: { [OFFLOADED_KWARG]: shaped.saved } }
            : {}),
        }),
      };
    }
  }

  // Step 3: Check if result is large and should become attachment
  try {
    if (success && rawResult !== undefined && content.length > threshold) {
      const attachment = createGraphAttachment(
        rawResult,
        toolCall.name,
        toolCall.id
      );

      // Store full data in memory (not in graph state) to avoid
      // MongoDB 16MB checkpoint limit. Graph state only gets metadata.
      storeAttachmentData(toolCall.id, attachment.data, threadId);

      // Create a lightweight version for graph state (without data)
      const stateAttachment: IGraphAttachment = {
        ...attachment,
        data: null, // Data stored in memory, not in graph state
      };

      logger?.debug(
        `[Attachment] Stored large result (${content.length} chars) as attachment "${toolCall.id}" (data in memory, metadata in state)`
      );

      const toolMessage = new ToolMessage({
        content: attachment.summary,
        tool_call_id: toolCall.id,
        name: toolCall.name,
      });

      return {
        toolMessage,
        attachment: { key: toolCall.id, value: stateAttachment },
      };
    }
  } catch (e) {
    // Fallback: return normal ToolMessage with full content
    logger?.warn(
      `[Attachment] Failed to create attachment, using full content: ${e}`
    );
  }

  // Step 4: Normal result (small or fallback)
  const toolMessage = new ToolMessage({
    content,
    tool_call_id: toolCall.id,
    name: toolCall.name,
  });

  return { toolMessage };
}

/**
 * Check if we should inject data from attachments.
 * Conditions:
 * 1. There are attachments available
 * 2. The configured data arg is truly undefined (not falsy — empty string, 0, false are valid)
 * 3. The tool schema actually supports the data argument (if schema is provided)
 *
 * @param args - The tool call arguments
 * @param attachments - Current attachments in state
 * @param dataArgName - Name of the argument to inject data into
 * @param toolSchema - Optional tool schema to validate the argument is supported
 */
function shouldInjectData(
  args: Record<string, any>,
  attachments: Record<string, IGraphAttachment>,
  dataArgName: string,
  toolSchema?: { properties?: Record<string, any>; required?: string[] }
): boolean {
  if (Object.keys(attachments).length === 0) return false;

  // Only inject when the argument is truly missing, not when it has any value
  if (args[dataArgName] !== undefined) return false;

  // If tool schema is provided, check if the dataArgName is a valid parameter
  if (toolSchema) {
    const hasProperty =
      toolSchema.properties && dataArgName in toolSchema.properties;
    const isRequired = toolSchema.required?.includes(dataArgName);

    // Only inject if the argument is defined in the schema
    if (!hasProperty && !isRequired) {
      return false;
    }
  }

  return true;
}

/** Exported for testing */
export const _internals = {
  shouldInjectData,
  getLatestAttachment,
};

/**
 * Get the most recently created attachment.
 */
function getLatestAttachment(
  attachments: Record<string, IGraphAttachment>
): IGraphAttachment | undefined {
  const entries = Object.values(attachments);
  if (entries.length === 0) return undefined;
  return entries.reduce((latest, curr) =>
    curr.createdAt > latest.createdAt ? curr : latest
  );
}
