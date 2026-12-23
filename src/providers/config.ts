import { ConfigurationError, MissingApiKeyError } from "../errors";
import type { Model } from "../types/model";
import { AnthropicModel } from "./anthropic";
import { GeminiModel } from "./gemini";
import { OpenAIModel } from "./openai";

export type ProviderName = "gemini" | "anthropic" | "openai";

export interface ProviderConfiguration {
  readonly provider: ProviderName;
  readonly model: string;
  readonly apiKey: string | undefined;
  readonly apiKeyVariable: string;
}

const PROVIDER_DEFAULTS: Record<ProviderName, { model: string; key: string }> = {
  gemini: { model: "gemini-2.5-flash", key: "GOOGLE_GENERATIVE_AI_API_KEY" },
  anthropic: { model: "claude-sonnet-4-20250514", key: "ANTHROPIC_API_KEY" },
  openai: { model: "gpt-4.1-mini", key: "OPENAI_API_KEY" },
};

/** Resolve provider selection and credentials without requiring a live key. */
export function resolveProviderConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
): ProviderConfiguration {
  const configuredProvider = environment.VYPER_PROVIDER?.trim().toLowerCase() || "gemini";
  if (configuredProvider !== "gemini" && configuredProvider !== "anthropic" && configuredProvider !== "openai") {
    throw new ConfigurationError(
      `VYPER_PROVIDER must be one of: gemini, anthropic, openai (received "${configuredProvider}")`,
    );
  }
  const provider = configuredProvider;
  const defaults = PROVIDER_DEFAULTS[provider];
  const legacyGeminiModel = provider === "gemini" ? environment.GEMINI_MODEL : undefined;
  const model = environment.VYPER_MODEL?.trim() || legacyGeminiModel?.trim() || defaults.model;
  const key = environment[defaults.key]?.trim();
  return {
    provider,
    model,
    apiKey: key ? key : undefined,
    apiKeyVariable: defaults.key,
  };
}

export function createProviderModel(configuration: ProviderConfiguration): Model {
  if (configuration.apiKey === undefined) {
    throw new MissingApiKeyError(configuration.apiKeyVariable);
  }
  switch (configuration.provider) {
    case "gemini":
      return new GeminiModel({ apiKey: configuration.apiKey, model: configuration.model });
    case "anthropic":
      return new AnthropicModel({ apiKey: configuration.apiKey, model: configuration.model });
    case "openai":
      return new OpenAIModel({ apiKey: configuration.apiKey, model: configuration.model });
  }
}

export function defaultContextWindow(provider: ProviderName): number {
  return provider === "gemini" ? 1_048_576 : 128_000;
}
