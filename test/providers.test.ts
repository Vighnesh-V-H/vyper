import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicModel } from "../src/providers/anthropic";
import { OpenAIModel } from "../src/providers/openai";
import { asToolCallId } from "../src/types/ids";
import type { ModelRequest } from "../src/types/model";

const originalFetch = globalThis.fetch;
function installFetch(
  handler: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
): void {
  globalThis.fetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect.bind(originalFetch),
  });
}
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const request: ModelRequest = {
  messages: [
    { role: "system", content: "Be helpful" },
    { role: "user", content: "read file" },
    {
      role: "assistant",
      toolCalls: [{ id: asToolCallId("call-1"), name: "read", arguments: { path: "a.ts" } }],
    },
    { role: "tool", toolCallId: asToolCallId("call-1"), content: "contents" },
  ],
  tools: [{
    name: "read",
    description: "Read a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  }],
};

describe("AnthropicModel", () => {
  test("maps system, tool round trips, tool schemas, response and usage", async () => {
    let sentBody = "";
    let sentApiKey = "";
    installFetch(async (_input, init) => {
      sentBody = String(init?.body);
      sentApiKey = new Headers(init?.headers).get("x-api-key") ?? "";
      return Response.json({
        content: [
          { type: "text", text: "done" },
          { type: "tool_use", id: "use-1", name: "read", input: { path: "b.ts" } },
        ],
        usage: { input_tokens: 15, output_tokens: 6 },
      });
    });

    const result = await new AnthropicModel({ apiKey: "secret", model: "claude-test" }).generate(request);
    expect(sentApiKey).toBe("secret");
    expect(sentBody).toContain('"system":"Be helpful"');
    expect(sentBody).toContain('"type":"tool_result"');
    expect(sentBody).toContain('"input_schema"');
    expect(result).toEqual({
      text: "done",
      toolCalls: [{ id: asToolCallId("use-1"), name: "read", arguments: { path: "b.ts" } }],
      usage: { inputTokens: 15, outputTokens: 6 },
    });
  });

  test("rejects malformed tool-use arguments", async () => {
    installFetch(async () => Response.json({
      content: [{ type: "tool_use", id: "use-1", name: "read", input: [] }],
    }));
    await expect(new AnthropicModel({ apiKey: "secret", model: "claude-test" }).generate(request))
      .rejects.toThrow("must be an object");
  });
});

describe("OpenAIModel", () => {
  test("maps conversation and tool schema, then parses tool calls and usage", async () => {
    let sentBody = "";
    installFetch(async (_input, init) => {
      sentBody = String(init?.body);
      return Response.json({
        choices: [{ message: {
          content: "",
          tool_calls: [{ id: "call-2", type: "function", function: { name: "read", arguments: '{"path":"b.ts"}' } }],
        } }],
        usage: { prompt_tokens: 20, completion_tokens: 3 },
      });
    });

    const result = await new OpenAIModel({ apiKey: "secret", model: "gpt-test" }).generate(request);
    expect(sentBody).toContain('"tool_call_id":"call-1"');
    expect(sentBody).toContain('"parameters"');
    expect(result).toEqual({
      text: "",
      toolCalls: [{ id: asToolCallId("call-2"), name: "read", arguments: { path: "b.ts" } }],
      usage: { inputTokens: 20, outputTokens: 3 },
    });
  });

  test("rejects malformed tool-call JSON rather than passing it to the agent", async () => {
    installFetch(async () => Response.json({
      choices: [{ message: {
        content: null,
        tool_calls: [{ id: "call-2", function: { name: "read", arguments: "{" } }],
      } }],
    }));
    await expect(new OpenAIModel({ apiKey: "secret", model: "gpt-test" }).generate(request))
      .rejects.toThrow("invalid JSON");
  });
});
