import { describe, expect, test } from "bun:test";
import { MissingApiKeyError } from "../src/errors";
import {
  createProviderModel,
  defaultContextWindow,
  resolveProviderConfiguration,
} from "../src/providers/config";
import { AnthropicModel } from "../src/providers/anthropic";
import { OpenAIModel } from "../src/providers/openai";

describe("provider configuration", () => {
  test("defaults to Gemini and preserves the legacy model override", () => {
    expect(resolveProviderConfiguration({ GEMINI_MODEL: "gemini-custom" })).toEqual({
      provider: "gemini",
      model: "gemini-custom",
      apiKey: undefined,
      apiKeyVariable: "GOOGLE_GENERATIVE_AI_API_KEY",
    });
  });

  test("selects Anthropic and OpenAI with provider-specific credentials", () => {
    const anthropic = resolveProviderConfiguration({
      VYPER_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: " a-key ",
    });
    expect(anthropic.provider).toBe("anthropic");
    expect(anthropic.apiKey).toBe("a-key");
    expect(createProviderModel(anthropic)).toBeInstanceOf(AnthropicModel);

    const openai = resolveProviderConfiguration({
      VYPER_PROVIDER: "openai",
      VYPER_MODEL: "gpt-custom",
      OPENAI_API_KEY: "o-key",
    });
    expect(openai.model).toBe("gpt-custom");
    expect(createProviderModel(openai)).toBeInstanceOf(OpenAIModel);
  });

  test("rejects unsupported providers and missing keys", () => {
    expect(() => resolveProviderConfiguration({ VYPER_PROVIDER: "other" }))
      .toThrow("VYPER_PROVIDER must be one of");
    expect(() => createProviderModel(resolveProviderConfiguration({ VYPER_PROVIDER: "openai" })))
      .toThrow(MissingApiKeyError);
  });

  test("uses provider-appropriate context defaults", () => {
    expect(defaultContextWindow("gemini")).toBe(1_048_576);
    expect(defaultContextWindow("anthropic")).toBe(128_000);
    expect(defaultContextWindow("openai")).toBe(128_000);
  });
});
