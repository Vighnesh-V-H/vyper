import { ProviderResponseError } from "../errors";
import { asToolCallId } from "../types/ids";
import type { Message, ToolCall } from "../types/message";
import type { Model, ModelRequest, ModelResponse, ModelTool } from "../types/model";
import { isNonEmptyString } from "../util/is-non-empty-string";
import { isRecord } from "../util/is-record";
import { omitUndefined } from "../util/omit-undefined";
import {
  requestJson,
  responseArguments,
  responseArray,
  responseObject,
  responseString,
} from "./common";

const DEFAULT_ENDPOINT = "https://api.openai.com/v1/chat/completions";

export interface OpenAIModelOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly endpoint?: string;
}

/** OpenAI Chat Completions API adapter using the platform fetch API. */
export class OpenAIModel implements Model {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #endpoint: string;

  constructor(options: OpenAIModelOptions) {
    this.#apiKey = options.apiKey;
    this.#model = options.model;
    this.#endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
  }

  async generate(input: ModelRequest): Promise<ModelResponse> {
    const body: Record<string, unknown> = {
      model: this.#model,
      messages: input.messages.map(toOpenAIMessage),
    };
    if (input.tools.length > 0) body.tools = input.tools.map(toOpenAITool);

    const data = responseObject(
      await requestJson(
        this.#endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.#apiKey}`,
          },
          body: JSON.stringify(body),
          signal: input.signal,
        },
        "OpenAI",
      ),
      "OpenAI",
    );
    const choices = responseArray(data.choices, "OpenAI choices");
    const first = choices[0];
    if (!isRecord(first) || !isRecord(first.message)) {
      throw new ProviderResponseError("OpenAI response is missing its first message");
    }
    const message = first.message;
    const text = message.content === null || message.content === undefined
      ? ""
      : responseString(message.content, "OpenAI message content");
    const toolCalls: ToolCall[] = [];
    if (message.tool_calls !== undefined) {
      for (const [index, callValue] of responseArray(message.tool_calls, "OpenAI tool_calls").entries()) {
        if (!isRecord(callValue) || !isRecord(callValue.function)) {
          throw new ProviderResponseError(`OpenAI tool call ${index} must contain a function`);
        }
        const id = callValue.id;
        const name = callValue.function.name;
        if (!isNonEmptyString(id) || !isNonEmptyString(name)) {
          throw new ProviderResponseError(`OpenAI tool call ${index} has an invalid id or name`);
        }
        const rawArguments = callValue.function.arguments;
        if (typeof rawArguments !== "string") {
          throw new ProviderResponseError(`OpenAI tool call ${name} arguments must be JSON text`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawArguments);
        } catch (error) {
          throw new ProviderResponseError(`OpenAI tool call ${name} arguments are invalid JSON`, { cause: error });
        }
        toolCalls.push({
          id: asToolCallId(id),
          name,
          arguments: responseArguments(parsed, `OpenAI tool ${name} arguments`),
        });
      }
    }
    if (text.length === 0 && toolCalls.length === 0) {
      throw new ProviderResponseError("OpenAI returned no text or tool calls");
    }
    const usage = isRecord(data.usage) &&
      typeof data.usage.prompt_tokens === "number" &&
      typeof data.usage.completion_tokens === "number"
      ? { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens }
      : undefined;
    return omitUndefined({ text, toolCalls, usage });
  }
}

function toOpenAIMessage(message: Message): Record<string, unknown> {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "assistant": {
      const toolCalls = message.toolCalls?.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
      return omitUndefined({
        role: "assistant",
        content: message.content ?? null,
        tool_calls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      });
    }
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}

function toOpenAITool(tool: ModelTool): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}
