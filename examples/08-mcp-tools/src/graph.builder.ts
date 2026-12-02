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
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";

/**
 * A tool shaped like one an MCP server exposes: a name, a description and a
 * JSON schema. Here it answers locally; in your app the function calls the
 * MCP server (for example through @langchain/mcp-adapters).
 */
function mockMcpTool(name: string, description: string) {
  return new DynamicStructuredTool({
    name,
    description,
    schema: z.object({
      query: z.string().describe("The query or input for the tool"),
    }),
    func: async ({ query }) =>
      JSON.stringify({
        tool: name,
        query,
        result: `Mock result for "${query}"`,
      }),
  });
}

const TOOLS = [
  mockMcpTool("search_documents", "Search the documents in the knowledge base"),
  mockMcpTool("get_user_info", "Get a user by their ID or email"),
  mockMcpTool("create_ticket", "Create a support ticket"),
];

/**
 * OpenAI with the tools bound when OPENAI_API_KEY is set; otherwise a canned
 * stand-in that never calls a tool, so the example boots without keys.
 */
function toolModel() {
  if (process.env.OPENAI_API_KEY) {
    return new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0 }).bindTools(
      TOOLS
    );
  }
  return new FakeListChatModel({
    responses: [
      "OPENAI_API_KEY is not set, so this is a canned reply and no tool was called. Set the key in .env to see the agent use the tools.",
    ],
  }).bindTools(TOOLS);
}

const AgentState = Annotation.Root({
  ...MessagesAnnotation.spec,
});

@Injectable()
export class McpAgentBuilder extends AbstractGraphBuilder<"1.0.0"> {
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
      .addNode("tools", new ToolNode(TOOLS))
      .addEdge(START, "agent")
      .addConditionalEdges("agent", next, ["tools", END])
      .addEdge("tools", "agent")
      .compile();
  }
}
