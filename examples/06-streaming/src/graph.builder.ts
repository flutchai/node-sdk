import { Injectable } from "@nestjs/common";
import {
  AbstractGraphBuilder,
  IGraphRequestPayload,
} from "@flutchai/flutch-sdk";
import {
  Annotation,
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { SystemMessage } from "@langchain/core/messages";

/**
 * OpenAI when OPENAI_API_KEY is set; otherwise a canned stand-in that streams
 * its reply chunk by chunk, so /stream shows events without keys.
 */
function chatModel(): BaseChatModel {
  if (process.env.OPENAI_API_KEY) {
    return new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0.7 });
  }
  return new FakeListChatModel({
    responses: [
      "OPENAI_API_KEY is not set, so this canned reply streams instead of a story. Set the key in .env for a model answer.",
    ],
    sleep: 10,
  });
}

const ChatState = Annotation.Root({
  ...MessagesAnnotation.spec,
});

/**
 * Nothing streaming-specific in the graph: the SDK streams every chat model
 * call made inside a node to /stream clients as SSE events, and /generate
 * returns the same answer in one response.
 */
@Injectable()
export class StreamingChatBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  private readonly model = chatModel();

  async buildGraph(_payload: IGraphRequestPayload) {
    const model = this.model;
    return new StateGraph(ChatState)
      .addNode("chat", async (state: typeof ChatState.State) => {
        const response = await model.invoke([
          new SystemMessage(
            "You are a storyteller. Tell short stories with vivid details."
          ),
          ...state.messages,
        ]);
        return { messages: [response] };
      })
      .addEdge(START, "chat")
      .addEdge("chat", END)
      .compile();
  }
}
