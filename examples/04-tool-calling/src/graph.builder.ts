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
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { AIMessage } from "@langchain/core/messages";
import { tools } from "./tools.js";

/**
 * OpenAI with the tools bound when OPENAI_API_KEY is set; otherwise a canned
 * stand-in that never calls a tool, so the example boots without keys.
 */
function toolModel() {
  if (process.env.OPENAI_API_KEY) {
    return new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0 }).bindTools(
      tools
    );
  }
  return new FakeListChatModel({
    responses: [
      "OPENAI_API_KEY is not set, so this is a canned reply and no tool was called. Set the key in .env to see the agent use its tools.",
    ],
  }).bindTools(tools);
}

const AgentState = Annotation.Root({
  ...MessagesAnnotation.spec,
});

/**
 * The agent loop: the model answers or asks for tools, the tool node runs
 * them, and the model sees the results.
 */
@Injectable()
export class ToolCallingAgentBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  private readonly model = toolModel();

  async buildGraph(_payload: IGraphRequestPayload) {
    const model = this.model;
    const next = (state: typeof AgentState.State) => {
      const last = state.messages[state.messages.length - 1] as AIMessage;
      return last?.tool_calls?.length ? "tools" : END;
    };

    return new StateGraph(AgentState)
      .addNode("agent", async (state: typeof AgentState.State) => ({
        messages: [await model.invoke(state.messages)],
      }))
      .addNode("tools", new ToolNode(tools))
      .addEdge(START, "agent")
      .addConditionalEdges("agent", next, ["tools", END])
      .addEdge("tools", "agent")
      .compile();
  }
}
