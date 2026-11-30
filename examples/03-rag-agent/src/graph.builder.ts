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
import { Document } from "@langchain/core/documents";
import { HumanMessage } from "@langchain/core/messages";

/**
 * OpenAI when OPENAI_API_KEY is set; otherwise a canned stand-in, so the
 * example boots and answers without keys.
 */
function chatModel(): BaseChatModel {
  if (process.env.OPENAI_API_KEY) {
    return new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0.3 });
  }
  return new FakeListChatModel({
    responses: [
      "OPENAI_API_KEY is not set, so this is a canned reply. The retrieve node still ran: see the documents in the graph state.",
    ],
  });
}

const DOCUMENTS = [
  new Document({
    pageContent:
      "The SDK turns a LangGraph.js graph into a NestJS service with /generate, /stream (SSE), /cancel and /health endpoints.",
  }),
  new Document({
    pageContent:
      "Graph builders extend AbstractGraphBuilder and are Nest providers, so nodes can use injected services.",
  }),
  new Document({
    pageContent:
      "The checkpointer keeps thread state: Postgres or MongoDB through UniversalGraphModule.forRoot options, in memory otherwise.",
  }),
  new Document({
    pageContent:
      "Graph versions are declared in forRoot versioning; a request picks one with graphType name::version.",
  }),
];

/**
 * Keyword overlap stands in for a vector store, so the example needs no
 * embeddings key. Swap in any LangChain retriever.
 */
function retrieve(query: string, k = 2): Document[] {
  const words = query
    .toLowerCase()
    .split(/\W+/)
    .filter(w => w.length > 2);
  return DOCUMENTS.map(doc => ({
    doc,
    score: words.filter(w => doc.pageContent.toLowerCase().includes(w)).length,
  }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map(s => s.doc);
}

const RagState = Annotation.Root({
  ...MessagesAnnotation.spec,
  documents: Annotation<Document[]>(),
});

/**
 * Retrieve, then answer from the retrieved context.
 */
@Injectable()
export class RagAgentBuilder extends AbstractGraphBuilder<"1.0.0"> {
  readonly version = "1.0.0" as const;

  private readonly model = chatModel();

  async buildGraph(_payload: IGraphRequestPayload) {
    const model = this.model;
    const question = (state: typeof RagState.State) =>
      String(state.messages[state.messages.length - 1]?.content ?? "");

    return new StateGraph(RagState)
      .addNode("retrieve", async (state: typeof RagState.State) => ({
        documents: retrieve(question(state)),
      }))
      .addNode("answer", async (state: typeof RagState.State) => {
        const context = state.documents
          .map((doc, i) => `[${i + 1}] ${doc.pageContent}`)
          .join("\n");
        const response = await model.invoke([
          new HumanMessage(
            `Answer from the context only. If it is not there, say so.\n\nContext:\n${context}\n\nQuestion: ${question(state)}`
          ),
        ]);
        return { messages: [response] };
      })
      .addEdge(START, "retrieve")
      .addEdge("retrieve", "answer")
      .addEdge("answer", END)
      .compile();
  }
}
