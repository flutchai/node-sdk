import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatMistralAI } from "@langchain/mistralai";
import { ChatOpenAI } from "@langchain/openai";
import { FakeListChatModel } from "@langchain/core/utils/testing";

export type LLMProvider = "openai" | "anthropic" | "mistral";

const KEYS: Record<LLMProvider, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  mistral: "MISTRAL_API_KEY",
};

/** Providers whose API key is set. */
export function availableProviders(): LLMProvider[] {
  return (Object.keys(KEYS) as LLMProvider[]).filter(p => process.env[KEYS[p]]);
}

/**
 * The provider's model, or a canned stand-in when its key is not set, so the
 * example boots and answers without keys.
 */
export function createModel(provider: LLMProvider): BaseChatModel {
  if (!process.env[KEYS[provider]]) {
    return new FakeListChatModel({
      responses: [
        `${KEYS[provider]} is not set, so this is a canned reply instead of ${provider}. Set the key in .env for a model answer.`,
      ],
    });
  }
  switch (provider) {
    case "openai":
      return new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0.7 });
    case "anthropic":
      return new ChatAnthropic({ model: "claude-haiku-4-5", maxTokens: 1024 });
    case "mistral":
      return new ChatMistralAI({ model: "mistral-small-latest" });
  }
}
