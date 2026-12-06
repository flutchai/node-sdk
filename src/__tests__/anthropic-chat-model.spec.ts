import { FlutchChatAnthropic } from "../models/anthropic-chat-model";

/**
 * The request body is what the API sees. `@langchain/anthropic` puts
 * `thinking: { type: "disabled" }` into it whenever the caller sets no thinking
 * mode, and Claude Sonnet 5.5 on the direct API rejects that value.
 */
describe("FlutchChatAnthropic request body", () => {
  const base = {
    model: "claude-sonnet-5-5",
    maxTokens: 1024,
    anthropicApiKey: "test-key",
  };

  it("leaves thinking out when none was configured", () => {
    const model = new FlutchChatAnthropic(base);

    expect(model.invocationParams()).not.toHaveProperty("thinking");
  });

  it("sends the configured thinking mode as given", () => {
    const model = new FlutchChatAnthropic({
      ...base,
      thinking: { type: "adaptive" },
    });

    expect(model.invocationParams().thinking).toEqual({
      type: "adaptive",
    });
  });

  it("sends an explicit disabled when it was asked for", () => {
    const model = new FlutchChatAnthropic({
      ...base,
      thinking: { type: "disabled" },
    });

    expect(model.invocationParams().thinking).toEqual({ type: "disabled" });
  });

  it("keeps the rest of the request as the library builds it", () => {
    const model = new FlutchChatAnthropic(base);
    const params = model.invocationParams();

    expect(params.model).toBe("claude-sonnet-5-5");
    expect(params.max_tokens).toBe(1024);
  });

  it("sends the constructor's cache_control in the request", () => {
    const model = new FlutchChatAnthropic({
      ...base,
      cache_control: { type: "ephemeral", ttl: "5m" },
    } as ConstructorParameters<typeof FlutchChatAnthropic>[0]);

    expect(model.invocationParams().cache_control).toEqual({
      type: "ephemeral",
      ttl: "5m",
    });
  });

  it("lets a call's cache_control win over the constructor's", () => {
    const model = new FlutchChatAnthropic({
      ...base,
      cache_control: { type: "ephemeral", ttl: "5m" },
    } as ConstructorParameters<typeof FlutchChatAnthropic>[0]);

    const params = model.invocationParams({
      cache_control: { type: "ephemeral", ttl: "1h" },
    } as Parameters<FlutchChatAnthropic["invocationParams"]>[0]);

    expect(params.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("sends no cache_control when none was configured", () => {
    const model = new FlutchChatAnthropic(base);

    expect(model.invocationParams().cache_control).toBeUndefined();
  });
});
