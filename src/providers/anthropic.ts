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

const DEFAULT_ENDPOINT = "https://api.anthropic.com/v1/messages";
const DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicModelOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly maxTokens?: number;
  readonly endpoint?: string;
}

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };
type AnthropicMessage = { role: "user" | "assistant"; content: string | AnthropicBlock[] };

/** Anthropic Messages API adapter using the platform fetch API. */
export class AnthropicModel implements Model {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #maxTokens: number;
  readonly #endpoint: string;

  constructor(options: AnthropicModelOptions) {
    if (!Number.isInteger(options.maxTokens ?? DEFAULT_MAX_TOKENS) || (options.maxTokens ?? DEFAULT_MAX_TOKENS) < 1) {
      throw new TypeError("Anthropic maxTokens must be a positive integer");
    }
    this.#apiKey = options.apiKey;
    this.#model = options.model;
    this.#maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.#endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
  }

  async generate(input: ModelRequest): Promise<ModelResponse> {
    const system = input.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const body: Record<string, unknown> = {
      model: this.#model,
      max_tokens: this.#maxTokens,
      messages: toAnthropicMessages(input.messages),
    };
    if (system.length > 0) body.system = system;
    if (input.tools.length > 0) body.tools = input.tools.map(toAnthropicTool);

    const data = responseObject(
      await requestJson(
        this.#endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": this.#apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(body),
          signal: input.signal,
        },
        "Anthropic",
      ),
      "Anthropic",
    );
    const blocks = responseArray(data.content, "Anthropic content");
    const text: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const blockValue of blocks) {
      if (!isRecord(blockValue)) throw new ProviderResponseError("Anthropic content block must be an object");
      if (blockValue.type === "text") {
        text.push(responseString(blockValue.text, "Anthropic text block"));
      } else if (blockValue.type === "tool_use") {
        const id = blockValue.id;
        const name = blockValue.name;
        if (!isNonEmptyString(id) || !isNonEmptyString(name)) {
          throw new ProviderResponseError("Anthropic tool-use id and name must be non-empty strings");
        }
        toolCalls.push({
          id: asToolCallId(id),
          name,
          arguments: responseArguments(blockValue.input, `Anthropic tool ${name} input`),
        });
      }
    }
    if (text.length === 0 && toolCalls.length === 0) {
      throw new ProviderResponseError("Anthropic returned no text or tool calls");
    }
    const usage = isRecord(data.usage) &&
      typeof data.usage.input_tokens === "number" &&
      typeof data.usage.output_tokens === "number"
      ? { inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens }
      : undefined;
    return omitUndefined({ text: text.join(""), toolCalls, usage });
  }
}

function toAnthropicMessages(messages: readonly Message[]): AnthropicMessage[] {
  const result: AnthropicMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      appendMessage(result, "user", message.content);
    } else if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (message.content) blocks.push({ type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
      }
      if (blocks.length > 0) appendMessage(result, "assistant", blocks);
    } else {
      const previous = result[result.length - 1];
      const block: AnthropicBlock = {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: message.content,
      };
      if (previous?.role === "user" && Array.isArray(previous.content)) previous.content.push(block);
      else result.push({ role: "user", content: [block] });
    }
  }
  return result;
}

function appendMessage(
  messages: AnthropicMessage[],
  role: AnthropicMessage["role"],
  content: string | AnthropicBlock[],
): void {
  const previous = messages[messages.length - 1];
  if (previous?.role === role && Array.isArray(previous.content) && Array.isArray(content)) {
    previous.content.push(...content);
  } else messages.push({ role, content });
}

function toAnthropicTool(tool: ModelTool): Record<string, unknown> {
  return { name: tool.name, description: tool.description, input_schema: tool.inputSchema };
}
