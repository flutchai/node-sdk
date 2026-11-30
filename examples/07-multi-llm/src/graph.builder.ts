import { Injectable } from "@nestjs/common";
import {
  AbstractGraphBuilder,
  IGraphRequestPayload,
} from "@flutchai/flutch-sdk";
import {
  Annotation,
  END,
  LangGraphRunnableConfig,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { SystemMessage } from "@langchain/core/messages";
import { createModel, LLMProvider } from "./model-factory.js";

const PROVIDERS: LLMProvider[] = ["openai", "anthropic", "mistral"];

const ChatState = Annotation.Root({
  ...MessagesAnnotation.spec,
});

/**
 * One graph, several providers: the request picks one with
 * config.configurable.provider ("openai" by default).
 */
@Injectable()
export class MultiLLMBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  private readonly models = new Map(PROVIDERS.map(p => [p, createModel(p)]));

  async buildGraph(_payload: IGraphRequestPayload) {
    const models = this.models;
    return new StateGraph(ChatState)
      .addNode(
        "chat",
        async (
          state: typeof ChatState.State,
          config: LangGraphRunnableConfig
        ) => {
          const requested = config.configurable?.provider as LLMProvider;
          const provider = PROVIDERS.includes(requested) ? requested : "openai";
          const response = await models
            .get(provider)!
            .invoke([
              new SystemMessage(
                `You are a concise assistant running on ${provider}.`
              ),
              ...state.messages,
            ]);
          return { messages: [response] };
        }
      )
      .addEdge(START, "chat")
      .addEdge("chat", END)
      .compile();
  }
}
