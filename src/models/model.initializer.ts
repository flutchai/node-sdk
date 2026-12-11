import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { BaseDocumentCompressor } from "@langchain/core/retrievers/document_compressors";
import { Embeddings } from "@langchain/core/embeddings";
import { ChatOpenAI, OpenAIEmbeddings } from "@langchain/openai";
import { Logger } from "@nestjs/common";
import { StructuredTool, DynamicStructuredTool } from "@langchain/core/tools";
import { Runnable } from "@langchain/core/runnables";
import { BaseLanguageModelInput } from "@langchain/core/language_models/base";
import { AIMessageChunk } from "@langchain/core/messages";
import { BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import { McpToolFilter } from "../tools/mcp-tool-filter";
import {
  ToolSearchCatalog,
  ToolSearchOptions,
  DEFAULT_TOOL_SEARCH_RESULTS,
  bindToolsWithSearch,
  createToolSearchTool,
  formatToolSearchResult,
  splitTools,
  toolSearchApplies,
  withToolReferences,
  TOOL_SEARCH_NAME,
} from "../tools/tool-search";
import {
  CallbackManager,
  parseCallbackConfigArg,
} from "@langchain/core/callbacks/manager";
import type { RunnableConfig } from "@langchain/core/runnables";
import { IAgentToolConfig } from "../tools/config";
import {
  isReasoningModel,
  hashToolsConfig as hashToolsConfigPure,
  hashCustomTools,
  generateModelCacheKey as generateModelCacheKeyPure,
  buildOpenAIModelConfig,
  resolveRouterURL,
  normalizeToolConfigs,
  resolveSamplingParams,
  resolvePromptCacheControl,
  buildReasoningRequestFields,
  mergeRequestFields,
  toOptionalNumber,
} from "./model.logic";
import type { PromptCacheControl } from "./model.logic";
import type { ChatBedrockConverseInput } from "@langchain/aws";
import { flutchFetch, flutchMistralHook } from "./flutch-context";
import { FlutchChatBedrockConverse } from "./bedrock-chat-model";
import { FlutchChatAnthropic } from "./anthropic-chat-model";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatCohere } from "@langchain/cohere";
import { CohereRerank } from "@langchain/cohere";
import { CohereClient } from "cohere-ai";
import { VoyageAIRerank } from "./rerankers/voyageai-rerank";

import { ModelProvider, ModelType } from "./enums";
import {
  IModelInitializer,
  Model,
  ModelByIdWithTypeConfig,
  ModelConfigWithTokenAndType,
  ChatModelCreator,
  RerankModelCreator,
  EmbeddingModelCreator,
  ChatModelOrRunnable,
} from "./model.interface";
import {
  ModelByIdConfig,
  ModelConfig,
  ModelConfigFetcher,
  ApiKeyResolver,
} from "./llm.types";

export class ModelInitializer implements IModelInitializer {
  private logger: Logger;

  // Cache for model configurations to avoid repeated API calls
  private modelConfigCache = new Map<string, ModelConfigWithTokenAndType>();

  // Cache for model instances to avoid recreating identical models
  private modelInstanceCache = new Map<string, Model>();

  // Tool-search catalogs, keyed like the model instance that uses them
  private toolSearchCatalogs = new Map<
    string,
    { catalog: ToolSearchCatalog; maxResults: number }
  >();

  private static readonly DEFAULT_ENV_MAP: Partial<
    Record<ModelProvider, string>
  > = {
    [ModelProvider.OPENAI]: "OPENAI_API_KEY",
    [ModelProvider.ANTHROPIC]: "ANTHROPIC_API_KEY",
    [ModelProvider.MISTRAL]: "MISTRAL_API_KEY",
    [ModelProvider.COHERE]: "COHERE_API_KEY",
    [ModelProvider.VOYAGEAI]: "VOYAGEAI_API_KEY",
  };

  constructor(
    private configFetcher?: ModelConfigFetcher,
    logger?: Logger,
    private apiKeyResolver?: ApiKeyResolver
  ) {
    this.logger = logger || new Logger(ModelInitializer.name);
  }

  /**
   * Resolve API key for a provider.
   * Priority: custom resolver > FLUTCH_API_TOKEN > provider-specific env var.
   */
  private resolveApiKey(provider: ModelProvider): string | undefined {
    if (this.apiKeyResolver) {
      return this.apiKeyResolver(provider);
    }
    if (process.env.FLUTCH_API_TOKEN) {
      return process.env.FLUTCH_API_TOKEN;
    }
    const envVar = ModelInitializer.DEFAULT_ENV_MAP[provider];
    return envVar ? process.env[envVar] : undefined;
  }

  /**
   * Resolve AWS region for Bedrock.
   */
  private resolveBedrockRegion(): string {
    return (
      process.env.BEDROCK_AWS_REGION ||
      process.env.AWS_REGION ||
      process.env.AWS_DEFAULT_REGION ||
      "us-east-1"
    );
  }

  /**
   * Resolve sampling parameters for a model, dropping them when the model
   * does not accept them (Claude Opus 4.7+, Claude 5 and newer).
   *
   * An explicitly requested value on such a model is **ignored with a warning**
   * rather than raising: the request must keep working, and the model runs at
   * its own default sampling behaviour. Pass `supportsSamplingParams: true` in
   * the config to force the params through anyway.
   *
   * @param modelIdentifiers every name the model is known by (catalog model
   *   name, Bedrock model id, …) — a match on any of them drops the params
   * @param wasExplicit whether the caller explicitly asked for these values
   *   (as opposed to inheriting a catalog/SDK default) — controls log level
   */
  private resolveSampling(
    modelIdentifiers: (string | undefined)[],
    requested: { temperature?: number; topP?: number; topK?: number },
    supportsSamplingParams?: boolean,
    wasExplicit = false
  ): { temperature?: number; topP?: number; topK?: number } {
    const resolved = resolveSamplingParams(
      modelIdentifiers,
      requested,
      supportsSamplingParams
    );

    if (!resolved.accepted && resolved.dropped.length > 0) {
      const message =
        `Model ${modelIdentifiers.filter(Boolean).join(" / ")} does not accept ` +
        `sampling parameters — ignoring ${resolved.dropped.join(", ")}. ` +
        `Set supportsSamplingParams: true to override.`;
      if (wasExplicit) {
        this.logger.warn(message);
      } else {
        this.logger.debug(message);
      }
    }

    return resolved.params;
  }

  /**
   * Generate hash from toolsConfig for cache key
   * Uses MD5 hash to create short, unique identifier
   */
  private hashToolsConfig(toolsConfig: IAgentToolConfig[]): string {
    return hashToolsConfigPure(toolsConfig);
  }

  /**
   * Generate cache key from ModelByIdConfig
   * Format: modelId:temperature:maxTokens[:toolsHash]
   * Example: "model123:0.7:4096" or "model123:0.7:4096:a1b2c3d4e5f6g7h8"
   */
  private generateModelCacheKey(config: ModelByIdConfig): string {
    const base = generateModelCacheKeyPure(
      config.modelId,
      config.temperature,
      config.maxTokens,
      config.toolsConfig,
      config.baseURL
    );
    // Inline MCP servers change the bound tool set — keep cache correct.
    // Absent → key is unchanged from before (existing agents unaffected).
    const withMcp =
      config.mcpServers && config.mcpServers.length > 0
        ? `${base}:mcp:${JSON.stringify(config.mcpServers)}`
        : base;
    // Same model + temperature but a different sampling-params override yields
    // a differently-configured instance — must not share a cache entry.
    const withSampling =
      config.supportsSamplingParams === undefined
        ? withMcp
        : `${withMcp}:sp:${config.supportsSamplingParams}`;
    // Prompt-cache overrides change the bound call options the same way.
    // Absent → key is unchanged from before (existing agents unaffected).
    const withCache =
      config.promptCache === undefined && config.promptCacheTtl === undefined
        ? withSampling
        : `${withSampling}:pc:${config.promptCache ?? "auto"}:${config.promptCacheTtl ?? "default"}`;
    // Effort changes the constructed model, and on Bedrock it also changes the
    // prompt-cache key — two efforts must never share one instance.
    const withEffort =
      config.effort === undefined
        ? withCache
        : `${withCache}:eff:${config.effort}`;
    // The thinking mode is a request field the same way. Absent → key unchanged.
    const withThinking =
      config.thinking === undefined
        ? withEffort
        : `${withEffort}:th:${config.thinking}`;
    // Passed-through request fields change every request. Absent → key unchanged.
    const withFields = config.requestFields
      ? `${withThinking}:rf:${JSON.stringify(config.requestFields)}`
      : withThinking;
    // Tool search binds a different tool set. Off → key unchanged.
    const withSearch = config.toolSearch?.enabled
      ? `${withFields}:ts:${JSON.stringify(config.toolSearch)}`
      : withFields;
    // The graph's own tools are bound too: two configs whose tools differ only
    // in a description must not share an instance. None → key unchanged.
    return config.customTools && config.customTools.length > 0
      ? `${withSearch}:ct:${hashCustomTools(config.customTools)}`
      : withSearch;
  }

  // Chat model creators
  private readonly chatModelCreators: Partial<
    Record<ModelProvider, ChatModelCreator>
  > = {
    [ModelProvider.OPENAI]: ({
      modelName,
      defaultTemperature,
      defaultMaxTokens,
      apiToken,
      baseURL,
      defaultEffort,
      requestFields,
    }) => {
      const config = buildOpenAIModelConfig(
        modelName,
        defaultTemperature,
        defaultMaxTokens,
        apiToken || this.resolveApiKey(ModelProvider.OPENAI) || "",
        defaultEffort
      );
      // Sent as given in the request body.
      if (requestFields) config.modelKwargs = requestFields;
      const routerURL = resolveRouterURL(baseURL);
      if (routerURL) {
        // Inject flutchFetch so X-Flutch-* headers from the current
        // AsyncLocalStorage context propagate to every router call.
        config.configuration = {
          baseURL: `${routerURL}/v1`,
          fetch: flutchFetch,
        };
      }
      return new ChatOpenAI(config);
    },

    [ModelProvider.ANTHROPIC]: (
      {
        modelName,
        defaultTemperature,
        defaultMaxTokens,
        apiToken,
        baseURL,
        defaultThinking,
        requestFields,
      },
      promptCacheControl
    ) => {
      const routerURL = resolveRouterURL(baseURL);
      // `thinking` and `output_config` are ChatAnthropic's own options (it
      // reads the first for its checks and writes the second after any extra
      // body field), so they go there; every other field rides in the body.
      const {
        thinking,
        output_config: outputConfig,
        ...invocationKwargs
      } = mergeRequestFields(
        defaultThinking && { thinking: { type: defaultThinking } },
        requestFields
      ) ?? {};
      return new FlutchChatAnthropic({
        modelName,
        // Claude Opus 4.7+ / Claude 5 reject `temperature` outright — the key
        // must be absent, not `undefined`.
        ...(defaultTemperature !== undefined && {
          temperature: defaultTemperature,
        }),
        maxTokens: defaultMaxTokens,
        // Top-level prompt caching: one breakpoint on the last cacheable block,
        // advanced automatically as the conversation grows. Survives the router
        // (which forwards the Anthropic body untouched) and is accepted by
        // Bedrock's InvokeModel schema behind it.
        ...(promptCacheControl && { cache_control: promptCacheControl }),
        // The thinking mode as the API's own parameter; absent when unset.
        ...(thinking !== undefined &&
          ({ thinking } as Record<string, unknown>)),
        ...(outputConfig !== undefined &&
          ({ outputConfig } as Record<string, unknown>)),
        ...(Object.keys(invocationKwargs).length > 0 && { invocationKwargs }),
        anthropicApiKey:
          apiToken || this.resolveApiKey(ModelProvider.ANTHROPIC),
        ...(routerURL && { anthropicApiUrl: routerURL }),
        // Tool search results become `tool_reference` blocks on the wire
        // (LangChain cannot express them). A request without a search passes
        // through untouched.
        clientOptions: {
          fetch: withToolReferences(routerURL ? flutchFetch : fetch),
        },
      }) as unknown as BaseChatModel;
    },

    [ModelProvider.COHERE]: ({
      modelName,
      defaultTemperature,
      defaultMaxTokens,
      apiToken,
      baseURL,
    }) => {
      const routerURL = resolveRouterURL(baseURL);
      const token = apiToken || this.resolveApiKey(ModelProvider.COHERE);
      return routerURL
        ? new ChatCohere({
            model: modelName,
            ...(defaultTemperature !== undefined && {
              temperature: defaultTemperature,
            }),
            client: new CohereClient({
              token,
              baseUrl: routerURL,
              // Inject X-Flutch-* headers from the ALS context on every
              // outbound request.
              fetch: flutchFetch,
            }),
          })
        : new ChatCohere({
            model: modelName,
            ...(defaultTemperature !== undefined && {
              temperature: defaultTemperature,
            }),
            apiKey: token,
          });
    },

    // Loaded on use: the Mistral client ships only as ESM, which CommonJS
    // consumers' test runners (jest) cannot load at import time.
    [ModelProvider.MISTRAL]: async ({
      modelName,
      defaultTemperature,
      defaultMaxTokens,
      apiToken,
      baseURL,
    }) => {
      const { ChatMistralAI } = await import("@langchain/mistralai");
      const routerURL = resolveRouterURL(baseURL);
      return new ChatMistralAI({
        model: modelName,
        ...(defaultTemperature !== undefined && {
          temperature: defaultTemperature,
        }),
        maxTokens: defaultMaxTokens,
        apiKey: apiToken || this.resolveApiKey(ModelProvider.MISTRAL),
        ...(routerURL && {
          serverURL: `${routerURL}/v1`,
          // Mistral SDK doesn't accept a custom fetch directly — its
          // beforeRequestHooks let us mutate the outgoing Request to add
          // X-Flutch-* headers from the ALS context.
          beforeRequestHooks: [flutchMistralHook],
        }),
      });
    },

    [ModelProvider.VOYAGEAI]: () => {
      throw new Error("VoyageAI chat models not implemented");
    },
  };

  // Rerank model creators
  private readonly rerankModelCreators: Record<
    ModelProvider,
    RerankModelCreator | undefined
  > = {
    [ModelProvider.COHERE]: ({
      modelName,
      apiToken,
      maxDocuments,
      baseURL,
    }) => {
      const routerURL = resolveRouterURL(baseURL);
      const token = apiToken || this.resolveApiKey(ModelProvider.COHERE);
      return routerURL
        ? new CohereRerank({
            model: modelName,
            topN: maxDocuments || 20,
            client: new CohereClient({ token, baseUrl: routerURL }),
          })
        : new CohereRerank({
            model: modelName,
            topN: maxDocuments || 20,
            apiKey: token,
          });
    },

    [ModelProvider.VOYAGEAI]: ({
      modelName,
      apiToken,
      maxDocuments,
      baseURL,
    }) => {
      const routerURL = resolveRouterURL(baseURL);
      return new VoyageAIRerank({
        apiKey: apiToken || this.resolveApiKey(ModelProvider.VOYAGEAI),
        model: modelName,
        topN: maxDocuments || 20,
        ...(routerURL && { baseUrl: routerURL }),
      });
    },

    // Other providers don't support rerank yet
    [ModelProvider.OPENAI]: undefined,
    [ModelProvider.ANTHROPIC]: undefined,
    [ModelProvider.MISTRAL]: undefined,
    [ModelProvider.AWS]: undefined,
  };

  // Embedding model creators
  private readonly embeddingModelCreators: Record<
    ModelProvider,
    EmbeddingModelCreator | undefined
  > = {
    [ModelProvider.OPENAI]: ({ modelName, apiToken, baseURL }) => {
      const routerURL = resolveRouterURL(baseURL);
      return new OpenAIEmbeddings({
        model: modelName,
        apiKey: apiToken || this.resolveApiKey(ModelProvider.OPENAI),
        ...(routerURL && {
          configuration: { baseURL: `${routerURL}/v1`, fetch: flutchFetch },
        }),
      });
    },

    // Other providers not yet implemented for embeddings
    [ModelProvider.ANTHROPIC]: undefined,
    [ModelProvider.COHERE]: undefined,
    [ModelProvider.MISTRAL]: undefined,
    [ModelProvider.AWS]: undefined,
    [ModelProvider.VOYAGEAI]: undefined,
  };

  // ══════════════════════════════════════════════════════════════
  //  initializeChatModel — overloaded: ModelConfig | ModelByIdConfig
  // ══════════════════════════════════════════════════════════════

  async initializeChatModel(
    config: ModelConfig | ModelByIdConfig,
    customTools?: DynamicStructuredTool[]
  ): Promise<ChatModelOrRunnable> {
    if ("provider" in config && "modelName" in config) {
      return this.initializeChatModelDirect(config as ModelConfig, customTools);
    }
    return this.initializeChatModelByIdInternal(config as ModelByIdConfig);
  }

  /**
   * Direct initialization by provider + modelName (no DB lookup).
   */
  private async initializeChatModelDirect(
    config: ModelConfig,
    customTools?: DynamicStructuredTool[]
  ): Promise<ChatModelOrRunnable> {
    const toolsConfig = normalizeToolConfigs(config.tools);
    const modelIdentifier = `${config.provider}:${config.modelName}`;
    const baseCacheKey = generateModelCacheKeyPure(
      modelIdentifier,
      config.temperature,
      config.maxTokens,
      toolsConfig,
      config.baseURL
    );
    const withSampling =
      config.supportsSamplingParams === undefined
        ? baseCacheKey
        : `${baseCacheKey}:sp:${config.supportsSamplingParams}`;
    // The custom tools bound below are part of the instance. None → key unchanged.
    const cacheKey =
      customTools && customTools.length > 0
        ? `${withSampling}:ct:${hashCustomTools(customTools)}`
        : withSampling;

    const cached = this.modelInstanceCache.get(cacheKey);
    if (cached) {
      this.logger.debug(`Using cached chat model instance: ${cacheKey}`);
      return cached as ChatModelOrRunnable;
    }

    const provider = config.provider;
    if (!Object.values(ModelProvider).includes(provider)) {
      throw new Error(
        `Unknown provider "${provider}". Valid: ${Object.values(ModelProvider).join(", ")}`
      );
    }

    const apiToken = this.resolveApiKey(provider);
    const maxTokens = toOptionalNumber(config.maxTokens) ?? 4096;

    // Claude Opus 4.7+ / Claude 5 reject sampling params — drop them instead of
    // letting the request fail with "`temperature` is deprecated for this model".
    // (`config.topP` is not forwarded to any provider today, so only the
    // temperature needs resolving here.)
    const sampling = this.resolveSampling(
      [config.modelName],
      { temperature: toOptionalNumber(config.temperature) ?? 0.7 },
      config.supportsSamplingParams,
      config.temperature !== undefined
    );

    const modelConfig: ModelConfigWithTokenAndType = {
      modelId: modelIdentifier,
      modelName: config.modelName,
      provider,
      modelType: ModelType.CHAT,
      defaultTemperature: sampling.temperature,
      defaultMaxTokens: maxTokens,
      apiToken,
      requiresApiKey: true,
      baseURL: config.baseURL,
      supportsSamplingParams: config.supportsSamplingParams,
    };

    this.logger.debug(
      `Creating chat model: ${modelIdentifier} (apiKeyResolved=${!!apiToken})`
    );

    const creator = this.chatModelCreators[provider];
    if (!creator) {
      throw new Error(`Chat models not supported for provider: ${provider}`);
    }

    const model = await creator(modelConfig);

    model.metadata = {
      ...model.metadata,
      modelId: modelIdentifier,
    };

    if (toolsConfig || customTools) {
      const boundModel = await this.bindToolsToModel(
        model,
        toolsConfig,
        customTools
      );
      this.modelInstanceCache.set(cacheKey, boundModel);
      return boundModel;
    }

    this.modelInstanceCache.set(cacheKey, model);
    return model;
  }

  /**
   * Legacy initialization by model ID (DB lookup via configFetcher).
   * @deprecated Pass ModelConfig with provider + modelName instead.
   */
  private async initializeChatModelByIdInternal(
    config: ModelByIdConfig
  ): Promise<ChatModelOrRunnable> {
    const cacheKey = this.generateModelCacheKey(config);

    const cachedModel = this.modelInstanceCache.get(cacheKey);
    if (cachedModel) {
      this.logger.debug(`Using cached chat model instance: ${cacheKey}`);
      return cachedModel as ChatModelOrRunnable;
    }

    const modelConfig = await this.getModelConfigWithType(config.modelId);

    if (modelConfig.modelType !== ModelType.CHAT) {
      throw new Error(
        `Model ${config.modelId} is not a chat model (type: ${modelConfig.modelType})`
      );
    }

    // Absent temperature/maxTokens must stay absent — `Number(undefined)` is
    // `NaN`, which providers reject or silently reinterpret.
    const requestedTemperature =
      toOptionalNumber(config.temperature) ??
      toOptionalNumber(modelConfig.defaultTemperature);

    // Claude Opus 4.7+ / Claude 5 reject sampling params. Check every name the
    // model is known by: the catalog name and the Bedrock model id can differ
    // (`claude-opus-4-7` vs `us.anthropic.claude-opus-4-7-...`).
    const sampling = this.resolveSampling(
      [modelConfig.modelName, modelConfig.bedrockModelId],
      { temperature: requestedTemperature },
      config.supportsSamplingParams ?? modelConfig.supportsSamplingParams,
      config.temperature !== undefined
    );

    const finalConfig: ModelConfigWithTokenAndType = {
      ...modelConfig,
      defaultTemperature: sampling.temperature,
      defaultMaxTokens:
        toOptionalNumber(config.maxTokens) ??
        toOptionalNumber(modelConfig.defaultMaxTokens),
      baseURL: config.baseURL ?? modelConfig.baseURL,
      defaultEffort: config.effort ?? modelConfig.defaultEffort,
      defaultThinking: config.thinking ?? modelConfig.defaultThinking,
      requestFields: config.requestFields,
    };

    // Prompt caching. Resolved once from every name the model is known by, and
    // applied by whichever path can express it: the Bedrock branch binds it as
    // a Converse call option, the Anthropic branch (which goes through the
    // router) sets the top-level parameter. Providers that cannot cache never
    // see a value, because the resolver only recognises Claude models.
    const promptCacheControl = resolvePromptCacheControl(
      [finalConfig.bedrockModelId, finalConfig.modelName],
      config.promptCache ?? modelConfig.promptCache,
      config.promptCacheTtl ?? modelConfig.promptCacheTtl
    );

    if (promptCacheControl) {
      this.logger.debug(
        `Prompt caching enabled for ${finalConfig.bedrockModelId ?? finalConfig.modelName} (ttl=${promptCacheControl.ttl})`
      );
    }

    this.logger.debug(`Creating new chat model instance: ${cacheKey}`);

    let model: BaseChatModel;
    if (finalConfig.useBedrock && finalConfig.bedrockModelId) {
      // FlutchChatBedrockConverse, not ChatBedrockConverse: it strips reasoning
      // blocks that the Converse request schema cannot represent (Claude Opus 5
      // returns signature-only "thinking"), which otherwise rejects every
      // multi-step tool call. No-op for models that don't emit such blocks.
      // Reasoning effort travels as a provider-specific request field. Key
      // omitted entirely when unset, so the request is byte-identical to what
      // it was before — which also keeps the prompt cache warm.
      // The thinking mode rides in the same field (`thinking.type`).
      // Passed-through request fields merge over both.
      const effortFields = mergeRequestFields(
        buildReasoningRequestFields(
          config.effort ?? modelConfig.defaultEffort,
          config.thinking ?? modelConfig.defaultThinking
        ),
        config.requestFields
      );

      model = new FlutchChatBedrockConverse({
        model: finalConfig.bedrockModelId,
        region: this.resolveBedrockRegion(),
        // Key omitted (not `undefined`) for models that reject sampling params.
        ...(finalConfig.defaultTemperature !== undefined && {
          temperature: finalConfig.defaultTemperature,
        }),
        ...(effortFields && {
          // Plain JSON: what Converse's DocumentType describes.
          additionalModelRequestFields:
            effortFields as ChatBedrockConverseInput["additionalModelRequestFields"],
        }),
        maxTokens: finalConfig.defaultMaxTokens,
        streaming: true,
      }) as unknown as BaseChatModel;
    } else {
      const creator = this.chatModelCreators[modelConfig.provider];
      if (!creator) {
        throw new Error(
          `Chat models not supported for provider: ${modelConfig.provider}`
        );
      }
      model = await creator(finalConfig, promptCacheControl);
    }

    model.metadata = {
      ...model.metadata,
      modelId: config.modelId,
    };

    if (
      config.toolsConfig ||
      config.customTools ||
      (config.mcpServers && config.mcpServers.length > 0)
    ) {
      const boundModel = await this.bindToolsToModel(
        model,
        config.toolsConfig,
        config.customTools,
        config.mcpServers,
        config.mcpContext,
        // Converse takes cache control as a per-call option; the Anthropic
        // client already got it as a constructor field, and handing it the
        // same value twice would put an unknown key in its call options.
        finalConfig.useBedrock ? promptCacheControl : undefined,
        config.toolSearch?.enabled
          ? { options: config.toolSearch, cacheKey }
          : undefined
      );
      this.modelInstanceCache.set(cacheKey, boundModel);
      return boundModel;
    }

    this.modelInstanceCache.set(cacheKey, model);
    return model;
  }

  /**
   * Bind tools to model (merge toolsConfig and customTools)
   * For toolsConfig: fetch tool executors from MCP Runtime
   * For customTools: use as-is (already prepared DynamicStructuredTool)
   *
   * `promptCacheControl` is the **Bedrock-only** half of prompt caching: it is
   * bound alongside the tools as a default call option, and `ChatBedrockConverse`
   * turns it into `cachePoint` blocks after the tool schemas, the system prompt
   * and the last message. Tool schemas dominate the request, so this is the one
   * place worth caching — a model with no tools keeps its plain `BaseChatModel`
   * type and no cache points (callers there rely on `withStructuredOutput` and
   * friends). The Anthropic client takes its cache settings in the constructor
   * instead and must not be handed them again here.
   *
   * Returns:
   * - Runnable when tools are bound (model.bindTools returns Runnable)
   * - BaseChatModel when no tools
   */
  private async bindToolsToModel(
    model: BaseChatModel,
    toolsConfig?: IAgentToolConfig[],
    customTools?: DynamicStructuredTool[],
    mcpServers?: Record<string, any>[],
    mcpContext?: Record<string, any>,
    promptCacheControl?: PromptCacheControl,
    toolSearch?: { options: ToolSearchOptions; cacheKey: string }
  ): Promise<
    | BaseChatModel
    | Runnable<BaseLanguageModelInput, AIMessageChunk, BaseChatModelCallOptions>
  > {
    const allTools: StructuredTool[] = [];
    const mcpToolsFound: StructuredTool[] = [];

    // Process toolsConfig + inline per-tenant MCP servers (dynamic schemas from MCP Runtime)
    const enabledToolsConfig = (toolsConfig || []).filter(
      tc => tc.enabled !== false
    );
    const hasInlineServers = !!(mcpServers && mcpServers.length > 0);

    if (enabledToolsConfig.length > 0 || hasInlineServers) {
      try {
        this.logger.debug(
          `Fetching ${enabledToolsConfig.length} tools (+${mcpServers?.length || 0} inline server(s)) with dynamic schemas from MCP Runtime`
        );

        // Use McpToolFilter to fetch tools with dynamic schemas
        const mcpToolFilter = new McpToolFilter();
        const mcpTools = await mcpToolFilter.getFilteredTools(
          enabledToolsConfig,
          mcpServers,
          mcpContext
        );

        this.logger.debug(
          `Successfully fetched ${mcpTools.length} tools with dynamic schemas from MCP Runtime`
        );

        allTools.push(...mcpTools);
        mcpToolsFound.push(...mcpTools);
      } catch (error) {
        this.logger.error(
          `Failed to fetch tools from MCP Runtime: ${error instanceof Error ? error.message : String(error)}`
        );
        // Continue without MCP tools
      }
    }

    // Add custom tools (already prepared)
    if (customTools && customTools.length > 0) {
      allTools.push(...customTools);
      this.logger.debug(`Added ${customTools.length} custom tools to model`);
    }

    // Bind tools to model if we have any
    if (allTools.length > 0) {
      this.logger.debug(`Binding ${allTools.length} tools to model`);

      // bindTools returns Runnable, not BaseChatModel. Its second argument is
      // merged into the bound call options, which is how `cache_control`
      // reaches ChatBedrockConverse.
      // `cache_control` is a ChatBedrockConverse-specific call option, so it is
      // not part of the base call-options type the generic `bindTools` takes.
      const boundOptions: Partial<BaseChatModelCallOptions> & {
        cache_control?: PromptCacheControl;
      } = { cache_control: promptCacheControl };

      if (
        toolSearch &&
        toolSearchApplies(toolSearch.options, allTools.length)
      ) {
        // Graph tools stay in sight: the graph's own flow relies on them.
        const { core, deferred } = splitTools(
          mcpToolsFound,
          toolSearch.options,
          customTools ?? []
        );
        if (deferred.length > 0) {
          const maxResults =
            toolSearch.options.maxResults ?? DEFAULT_TOOL_SEARCH_RESULTS;
          const catalog = new ToolSearchCatalog(deferred);
          this.toolSearchCatalogs.set(toolSearch.cacheKey, {
            catalog,
            maxResults,
          });
          // Claude through the Messages API loads deferred tools itself and
          // keeps the prompt cache; every other client binds per turn.
          const mode = model instanceof ChatAnthropic ? "deferred" : "rebind";
          this.logger.debug(
            `Tool search (${mode}): ${core.length + (customTools?.length ?? 0)} tools in sight, ${deferred.length} found on demand`
          );
          return bindToolsWithSearch({
            model,
            core: [...core, ...(customTools ?? [])],
            deferred,
            searchTool: createToolSearchTool(
              catalog,
              maxResults,
              toolSearch.options.index === true
            ),
            mode,
            bindOptions: promptCacheControl ? boundOptions : undefined,
          }) as Runnable<
            BaseLanguageModelInput,
            AIMessageChunk,
            BaseChatModelCallOptions
          >;
        }
      }

      const modelWithTools = promptCacheControl
        ? model.bindTools(allTools, boundOptions)
        : model.bindTools(allTools);
      return modelWithTools;
    }

    return model;
  }

  /**
   * Runs a `search_tools` call. `config` must be the one the model was
   * initialized with (same tools, same `toolSearch`): it names the catalog.
   * Emits tool start/end events like `McpRuntimeHttpClient.executeToolWithEvents`,
   * so the call shows as a finished step in the chat.
   *
   * Never throws: a failure comes back as the tool's answer.
   */
  async searchTools(
    config: ModelByIdConfig,
    args: { query?: unknown; limit?: unknown },
    runConfig?: RunnableConfig
  ): Promise<{ content: string; success: boolean }> {
    const parsedConfig = parseCallbackConfigArg(runConfig);
    const callbackManager = CallbackManager.configure(parsedConfig.callbacks);
    const runManager = await callbackManager?.handleToolStart(
      {
        name: TOOL_SEARCH_NAME,
        lc: 1,
        type: "not_implemented",
        id: ["langchain", "tools", TOOL_SEARCH_NAME],
      },
      JSON.stringify(args ?? {}),
      parsedConfig.runId,
      undefined,
      parsedConfig.tags,
      parsedConfig.metadata,
      TOOL_SEARCH_NAME
    );

    try {
      const key = this.generateModelCacheKey(config);
      if (!this.toolSearchCatalogs.has(key)) {
        // A new pod, or the model was evicted: building it builds the catalog.
        await this.initializeChatModel(config);
      }
      const entry = this.toolSearchCatalogs.get(key);
      const query = typeof args?.query === "string" ? args.query : "";
      const limit = Number(args?.limit);
      const content = !entry
        ? JSON.stringify({
            error:
              "Tool search is not available for this agent: every tool is already loaded.",
          })
        : !query.trim()
          ? JSON.stringify({ error: "query is required" })
          : formatToolSearchResult(
              entry.catalog.search(
                query,
                Number.isFinite(limit) && limit > 0 ? limit : entry.maxResults
              )
            );
      await runManager?.handleToolEnd(content);
      return { content, success: !!entry && !!query.trim() };
    } catch (error) {
      await runManager?.handleToolError(error);
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Tool search failed: ${message}`);
      return {
        content: JSON.stringify({ error: `Tool search failed: ${message}` }),
        success: false,
      };
    }
  }

  async initializeRerankModel(
    config: ModelByIdConfig
  ): Promise<BaseDocumentCompressor> {
    // Generate cache key for this rerank model configuration
    const cacheKey = this.generateModelCacheKey(config);

    // Check if we already have this exact model instance cached
    const cachedModel = this.modelInstanceCache.get(cacheKey);
    if (cachedModel) {
      this.logger.debug(`Using cached rerank model instance: ${cacheKey}`);
      return cachedModel as BaseDocumentCompressor;
    }

    const modelConfig = await this.getModelConfigWithType(config.modelId);

    if (modelConfig.modelType !== ModelType.RERANK) {
      throw new Error(
        `Model ${config.modelId} is not a rerank model (type: ${modelConfig.modelType})`
      );
    }

    const creator = this.rerankModelCreators[modelConfig.provider];
    if (!creator) {
      throw new Error(
        `Rerank models not supported for provider: ${modelConfig.provider}`
      );
    }

    this.logger.debug(`Creating new rerank model instance: ${cacheKey}`);
    const model = creator(modelConfig);

    // Attach modelId to model metadata - will automatically propagate to all events
    (model as any).metadata = {
      ...(model as any).metadata,
      modelId: config.modelId,
    };

    // Cache the created model instance
    this.modelInstanceCache.set(cacheKey, model);

    return model;
  }

  async initializeEmbeddingModel(config: ModelByIdConfig): Promise<Embeddings> {
    // Generate cache key for this embedding model configuration
    const cacheKey = this.generateModelCacheKey(config);

    // Check if we already have this exact model instance cached
    const cachedModel = this.modelInstanceCache.get(cacheKey);
    if (cachedModel) {
      this.logger.debug(`Using cached embedding model instance: ${cacheKey}`);
      return cachedModel as Embeddings;
    }

    const modelConfig = await this.getModelConfigWithType(config.modelId);

    if (modelConfig.modelType !== ModelType.EMBEDDING) {
      throw new Error(
        `Model ${config.modelId} is not an embedding model (type: ${modelConfig.modelType})`
      );
    }

    const creator = this.embeddingModelCreators[modelConfig.provider];
    if (!creator) {
      throw new Error(
        `Embedding models not supported for provider: ${modelConfig.provider}`
      );
    }

    this.logger.debug(`Creating new embedding model instance: ${cacheKey}`);
    const model = creator(modelConfig);

    // Attach modelId to model metadata - will automatically propagate to all events
    (model as any).metadata = {
      ...(model as any).metadata,
      modelId: config.modelId,
    };

    // Cache the created model instance
    this.modelInstanceCache.set(cacheKey, model);

    return model;
  }

  // === NEW TYPED METHODS ===

  async createChatModelById(modelId: string): Promise<ChatModelOrRunnable> {
    const config = await this.getModelConfigWithType(modelId);

    if (config.modelType !== ModelType.CHAT) {
      throw new Error(
        `Model ${modelId} is not a chat model, got: ${config.modelType}`
      );
    }

    return this.initializeChatModel(config);
  }

  async createRerankModelById(
    modelId: string
  ): Promise<BaseDocumentCompressor> {
    const config = await this.getModelConfigWithType(modelId);

    if (config.modelType !== ModelType.RERANK) {
      throw new Error(
        `Model ${modelId} is not a rerank model, got: ${config.modelType}`
      );
    }

    return this.initializeRerankModel(config);
  }

  async createEmbeddingModelById(modelId: string): Promise<Embeddings> {
    const config = await this.getModelConfigWithType(modelId);

    if (config.modelType !== ModelType.EMBEDDING) {
      throw new Error(
        `Model ${modelId} is not an embedding model, got: ${config.modelType}`
      );
    }

    return this.initializeEmbeddingModel(config);
  }

  async createModelById(
    modelId: string,
    expectedType?: ModelType
  ): Promise<Model> {
    const config = await this.getModelConfigWithType(modelId);

    // Check if it matches the expected type
    if (expectedType && config.modelType !== expectedType) {
      throw new Error(
        `Model ${modelId} expected to be ${expectedType}, but got: ${config.modelType}`
      );
    }

    return this.initializeModelByType(config);
  }

  // === LEGACY METHODS ===

  async initializeModelByType(config: ModelByIdWithTypeConfig): Promise<Model> {
    switch (config.modelType) {
      case ModelType.CHAT:
        return this.initializeChatModel(config);

      case ModelType.RERANK:
        return this.initializeRerankModel(config);

      case ModelType.EMBEDDING:
        return this.initializeEmbeddingModel(config);

      case ModelType.IMAGE:
      case ModelType.SPEECH:
        throw new Error(`Model type ${config.modelType} not yet supported`);

      default:
        throw new Error(`Unknown model type: ${config.modelType}`);
    }
  }

  async getModelConfigWithType(
    modelId: string
  ): Promise<ModelConfigWithTokenAndType> {
    // Check if we already have this model config cached
    const cachedConfig = this.modelConfigCache.get(modelId);
    if (cachedConfig) {
      this.logger.debug(`Using cached model config: ${modelId}`);
      return cachedConfig;
    }

    this.logger.debug(`Fetching model config: ${modelId}`);

    // Get base configuration
    const baseConfig = this.configFetcher
      ? await this.configFetcher(modelId)
      : await this.fetchFromApi(modelId);

    // Model config loaded successfully

    // Extend with model type and additional fields
    const result = {
      ...baseConfig,
      modelType: (baseConfig as any).modelType || ModelType.CHAT, // Fallback for legacy models
      maxDocuments: (baseConfig as any).maxDocuments,
      dimensions: (baseConfig as any).dimensions,
      supportedFormats: (baseConfig as any).supportedFormats,
    };

    // Model type resolved

    // Cache the result to avoid repeated API calls
    this.modelConfigCache.set(modelId, result);

    return result;
  }

  isModelTypeSupported(modelType: ModelType): boolean {
    return [ModelType.CHAT, ModelType.RERANK, ModelType.EMBEDDING].includes(
      modelType
    );
  }

  getSupportedModelTypes(): ModelType[] {
    return [ModelType.CHAT, ModelType.RERANK, ModelType.EMBEDDING];
  }

  /**
   * Clear all cached model configurations and instances
   */
  clearCache(): void {
    this.logger.debug(
      `Clearing ModelInitializer cache: ${this.modelConfigCache.size} configs, ${this.modelInstanceCache.size} instances`
    );
    this.modelConfigCache.clear();
    this.modelInstanceCache.clear();
  }

  /**
   * Clear cached data for a specific model ID
   */
  clearModelCache(modelId: string): void {
    this.modelConfigCache.delete(modelId);

    // Clear all instances that use this model ID
    const keysToDelete: string[] = [];
    for (const [key] of this.modelInstanceCache.entries()) {
      if (key.startsWith(`${modelId}:`)) {
        keysToDelete.push(key);
      }
    }

    keysToDelete.forEach(key => {
      this.modelInstanceCache.delete(key);
    });

    this.logger.debug(
      `Cleared cache for model ${modelId}: ${keysToDelete.length} instances`
    );
  }

  /**
   * Get cache statistics for monitoring
   */
  getCacheStats() {
    return {
      configCacheSize: this.modelConfigCache.size,
      instanceCacheSize: this.modelInstanceCache.size,
      configCacheKeys: Array.from(this.modelConfigCache.keys()),
      instanceCacheKeys: Array.from(this.modelInstanceCache.keys()),
    };
  }

  // Simple API request for microservices (copy from original LLMInitializer)
  private async fetchFromApi(
    modelId: string
  ): Promise<ModelConfigWithTokenAndType> {
    const apiUrl = process.env.API_URL;
    const token = process.env.INTERNAL_API_TOKEN;

    if (!token) {
      throw new Error("INTERNAL_API_TOKEN required for API mode");
    }

    const url = `${apiUrl}/internal/model-catalog/models/${modelId}/config`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        "x-internal-token": token,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch model config: ${response.status} ${response.statusText}`
      );
    }

    const config = await response.json();

    // Extend configuration with model type
    const result = {
      ...config,
      modelType: config.modelType || ModelType.CHAT, // Fallback for compatibility
    };

    return result;
  }
}
