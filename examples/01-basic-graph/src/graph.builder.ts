import { Injectable } from "@nestjs/common";
import {
  AbstractGraphBuilder,
  IGraphRequestPayload,
  createStaticMessage,
} from "@flutchai/flutch-sdk";
import {
  Annotation,
  END,
  LangGraphRunnableConfig,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";

const EchoState = Annotation.Root({
  ...MessagesAnnotation.spec,
});

/**
 * The smallest graph: one node that answers with the user's last message.
 * No model and no API keys.
 */
@Injectable()
export class BasicGraphBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  async buildGraph(_payload: IGraphRequestPayload) {
    return new StateGraph(EchoState)
      .addNode(
        "echo",
        async (
          state: typeof EchoState.State,
          config: LangGraphRunnableConfig
        ) => {
          const last = state.messages[state.messages.length - 1];
          const text =
            typeof last?.content === "string"
              ? last.content
              : JSON.stringify(last?.content ?? "");
          // createStaticMessage also streams the text to /stream clients
          const reply = await createStaticMessage(`You said: ${text}`, config);
          return { messages: [reply] };
        }
      )
      .addEdge(START, "echo")
      .addEdge("echo", END)
      .compile();
  }
}
