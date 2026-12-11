import {
  AIMessage,
  type BaseMessage,
  type MessageContent,
} from "@langchain/core/messages";
import {
  type BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type ChannelVersions,
  copyCheckpoint,
  isDeltaSnapshot,
  uuid6,
} from "@langchain/langgraph-checkpoint";

/**
 * What goes into the fork's messages channel.
 * - "all": the messages as they are, tool calls and their results included.
 * - "conversation": what the user and the agent said to each other: user messages and the agent's text, without
 *   tool calls, tool results, system messages or reasoning.
 */
export type ForkMessagesMode = "all" | "conversation";

/**
 * What a graph tells the SDK about its history for a "conversation" fork. A builder returns it from `threadFork`;
 * null means its threads cannot be forked.
 */
export interface ThreadForkHooks {
  /**
   * A user message as the client wrote it, without what the graph added to it (context lines, the contact's memory,
   * request metadata); null drops it, as for the graph's own notes to the model. Default: the message as it is.
   */
  clientMessage?: (message: BaseMessage) => BaseMessage | null;
  /** State channels a "conversation" fork carries besides the history. Default: none. */
  channels?: string[];
}

export interface ForkThreadOptions {
  sourceThreadId: string;
  /** Must have no checkpoints yet. */
  targetThreadId: string;
  /** The source checkpoint to fork from, for a fork that stays at the moment it was shared; the latest when absent. */
  checkpointId?: string;
  /**
   * The state channels the fork carries over. Default: every channel in "all" mode; in "conversation" mode the
   * history and the graph's `channels`.
   */
  channels?: string[];
  /** Default "all". */
  messages?: ForkMessagesMode;
  /** The channel that holds the history. Default "messages". */
  messagesChannel?: string;
  /** The source graph's hooks (its builder's `threadFork`). */
  hooks?: ThreadForkHooks;
}

export interface ForkThreadResult {
  threadId: string;
  checkpointId: string;
  sourceThreadId: string;
  sourceCheckpointId: string;
  channels: string[];
  /** Messages in the fork's history; absent when the fork carries no messages channel. */
  messageCount?: number;
}

export type ThreadForkErrorCode =
  | "NOT_SUPPORTED"
  | "SOURCE_NOT_FOUND"
  | "TARGET_EXISTS"
  | "RUN_IN_PROGRESS"
  | "UNKNOWN_CHANNEL"
  | "DELTA_CHANNEL"
  | "INVALID_REQUEST";

export class ThreadForkError extends Error {
  constructor(
    readonly code: ThreadForkErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ThreadForkError";
  }
}

// Root-graph checkpoints live under the default namespace whatever the run's checkpoint_ns.
const ROOT_NS = "";

const configOf = (threadId: string, checkpointId?: string) => ({
  configurable: {
    thread_id: threadId,
    checkpoint_ns: ROOT_NS,
    ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
  },
});

const TEXT_BLOCK_TYPES = new Set(["text"]);

/** The agent's words in a message, without tool calls or reasoning; null when nothing is left. */
function conversationTextOf(content: MessageContent): MessageContent | null {
  if (typeof content === "string") return content.trim() ? content : null;
  const blocks = content.filter(
    block =>
      TEXT_BLOCK_TYPES.has((block as { type?: string })?.type ?? "") &&
      !!(block as { text?: string }).text?.trim()
  );
  return blocks.length ? blocks : null;
}

/**
 * Keeps only what the user and the agent said to each other. A model call that only called tools leaves nothing,
 * and an answer keeps its text without its tool calls, so no tool call is left without its result.
 */
export function conversationMessages(
  messages: BaseMessage[],
  hooks: ThreadForkHooks = {}
): BaseMessage[] {
  const kept: BaseMessage[] = [];
  for (const message of messages) {
    const type = message._getType();
    if (type === "human") {
      const client = hooks.clientMessage
        ? hooks.clientMessage(message)
        : message;
      if (client) kept.push(client);
      continue;
    }
    if (type !== "ai") continue;
    const content = conversationTextOf(message.content);
    if (content === null) continue;
    const ai = message as AIMessage;
    const { reasoning: _reasoning, ...kwargs } = (ai.additional_kwargs ??
      {}) as Record<string, unknown>;
    delete kwargs.tool_calls;
    kept.push(
      new AIMessage({
        id: ai.id,
        name: ai.name,
        content,
        additional_kwargs: kwargs,
        response_metadata: ai.response_metadata,
      })
    );
  }
  return kept;
}

/**
 * Copies a thread's state into a new thread, so a conversation can go on from where another one stopped without
 * touching the original. Works on the checkpointer, without building the graph: the fork is the source checkpoint
 * under a new id, keeping what the graph has seen, so the next run on the fork starts from new input as it would on
 * the source. Refuses a source in the middle of a run or waiting on an interrupt, and a graph whose channels are
 * kept as deltas, which a single checkpoint does not hold.
 */
export async function forkThread(
  saver: BaseCheckpointSaver,
  options: ForkThreadOptions
): Promise<ForkThreadResult> {
  const { sourceThreadId, targetThreadId } = options;
  if (!sourceThreadId || !targetThreadId) {
    throw new ThreadForkError(
      "INVALID_REQUEST",
      "sourceThreadId and targetThreadId are required"
    );
  }
  if (sourceThreadId === targetThreadId) {
    throw new ThreadForkError(
      "INVALID_REQUEST",
      "targetThreadId must differ from sourceThreadId"
    );
  }
  const mode = options.messages ?? "all";
  if (mode !== "all" && mode !== "conversation") {
    throw new ThreadForkError(
      "INVALID_REQUEST",
      `messages must be "all" or "conversation", got "${mode}"`
    );
  }
  const messagesChannel = options.messagesChannel ?? "messages";

  const source = await saver.getTuple(
    configOf(sourceThreadId, options.checkpointId)
  );
  if (!source) {
    throw new ThreadForkError(
      "SOURCE_NOT_FOUND",
      options.checkpointId
        ? `Checkpoint ${options.checkpointId} of thread ${sourceThreadId} not found`
        : `Thread ${sourceThreadId} has no checkpoints`
    );
  }
  if (await saver.getTuple(configOf(targetThreadId))) {
    throw new ThreadForkError(
      "TARGET_EXISTS",
      `Thread ${targetThreadId} already has checkpoints`
    );
  }
  // A finished run leaves its last checkpoint without writes; writes on it are a run going on or an interrupt.
  if (source.pendingWrites?.length) {
    throw new ThreadForkError(
      "RUN_IN_PROGRESS",
      `Thread ${sourceThreadId} is in the middle of a run or waiting on an interrupt`
    );
  }

  const checkpoint = copyCheckpoint(source.checkpoint);
  const deltaChannels = [
    ...Object.keys(source.metadata?.counters_since_delta_snapshot ?? {}),
    ...Object.entries(checkpoint.channel_values)
      .filter(([, value]) => isDeltaSnapshot(value))
      .map(([name]) => name),
  ];
  if (deltaChannels.length) {
    throw new ThreadForkError(
      "DELTA_CHANNEL",
      `Channels ${[...new Set(deltaChannels)].join(", ")} are kept as deltas, which one checkpoint does not hold`
    );
  }

  const values = checkpoint.channel_values;
  const available = Object.keys(values);
  const channels =
    options.channels ??
    (mode === "conversation"
      ? [messagesChannel, ...(options.hooks?.channels ?? [])].filter(name =>
          available.includes(name)
        )
      : available);
  const unknown = channels.filter(name => !available.includes(name));
  if (unknown.length) {
    throw new ThreadForkError(
      "UNKNOWN_CHANNEL",
      `Thread ${sourceThreadId} has no channels ${unknown.join(", ")}; it has ${available.join(", ") || "none"}`
    );
  }
  for (const name of available) {
    if (channels.includes(name)) continue;
    delete values[name];
    delete checkpoint.channel_versions[name];
  }

  let messageCount: number | undefined;
  if (Array.isArray(values[messagesChannel])) {
    if (mode === "conversation") {
      values[messagesChannel] = conversationMessages(
        values[messagesChannel] as BaseMessage[],
        options.hooks
      );
    }
    messageCount = (values[messagesChannel] as unknown[]).length;
  }

  const forked: Checkpoint = {
    ...checkpoint,
    id: uuid6(-1),
    ts: new Date().toISOString(),
  };
  const metadata: CheckpointMetadata = {
    source: "fork",
    step: source.metadata?.step ?? -1,
    parents: {},
    fork: {
      threadId: sourceThreadId,
      checkpointId: source.checkpoint.id,
      messages: mode,
    },
  } as CheckpointMetadata;
  const saved = await saver.put(
    configOf(targetThreadId),
    forked,
    metadata,
    forked.channel_versions as ChannelVersions
  );

  return {
    threadId: targetThreadId,
    checkpointId:
      (saved.configurable?.checkpoint_id as string | undefined) ?? forked.id,
    sourceThreadId,
    sourceCheckpointId: source.checkpoint.id,
    channels: Object.keys(values),
    ...(messageCount !== undefined ? { messageCount } : {}),
  };
}
