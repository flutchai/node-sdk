import { Inject, Injectable } from "@nestjs/common";
import {
  AbstractGraphBuilder,
  IGraphRequestPayload,
} from "@flutchai/flutch-sdk";
import {
  Annotation,
  BaseCheckpointSaver,
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

const ChatState = Annotation.Root({
  ...MessagesAnnotation.spec,
});

/**
 * OpenAI when OPENAI_API_KEY is set; otherwise a canned stand-in, so the
 * example boots and answers without keys.
 */
function chatModel(): BaseChatModel {
  if (process.env.OPENAI_API_KEY) {
    return new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0.7 });
  }
  return new FakeListChatModel({
    responses: [
      "OPENAI_API_KEY is not set, so this is a canned reply. Set it in .env for a model answer.",
    ],
  });
}

/**
 * A chat agent: one model node over the message history. The SDK keeps the
 * history per thread_id in its checkpointer (in memory by default; Postgres or
 * MongoDB through forRoot options), so a follow-up request with the same
 * thread_id continues the conversation.
 */
@Injectable()
export class ChatAgentBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  @Inject("CHECKPOINTER")
  private readonly checkpointer: BaseCheckpointSaver;

  private readonly model = chatModel();

  async buildGraph(_payload: IGraphRequestPayload) {
    const model = this.model;
    return new StateGraph(ChatState)
      .addNode("chat", async (state: typeof ChatState.State) => {
        const response = await model.invoke(state.messages);
        return { messages: [response] };
      })
      .addEdge(START, "chat")
      .addEdge("chat", END)
      .compile({ checkpointer: this.checkpointer });
  }
}
