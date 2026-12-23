import { describe, expect, test } from "bun:test";
import { createRef, forwardRef, useImperativeHandle } from "react";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import { ChatSession } from "../../src/session/chat";
import { AgentEventType, AgentStatus } from "../../src/types/agent";
import type { AgentResult } from "../../src/types/agent";
import type { ChatAgent } from "../../src/types/session";
import { asToolCallId } from "../../src/types/ids";
import type {
  ToolApprovalProvider,
  ToolApprovalRequest,
  ToolCatalog,
} from "../../src/types/tools";
import type { ChatController, ChatOpener } from "../src/chat/use-chat";
import { useChat } from "../src/chat/use-chat";
import type { TuiConfig } from "../src/types";

const tools: ToolCatalog = {
  get: () => undefined,
  list: () => [],
};

function testConfig(): TuiConfig {
  return {
    cwd: process.cwd(),
    branch: "test-branch",
    provider: "gemini",
    model: "test-model",
    apiKey: "test-key",
    apiKeyVariable: "GOOGLE_GENERATIVE_AI_API_KEY",
    instructions: "test instructions",
    maxSteps: 4,
    toolConcurrency: 1,
    contextWindow: 128_000,
    sessionDirectory: "/tmp/vyper-sessions",
    tools,
    toolSummaries: [],
    runtime: "Bun test",
  };
}

function completed(output: string): AgentResult {
  return {
    status: AgentStatus.Completed,
    messages: [],
    output,
    steps: 1,
    usage: { inputTokens: 1, outputTokens: 1 },
  };
}

interface ProbeProps {
  readonly config: TuiConfig;
  readonly openChat: ChatOpener;
}

const Probe = forwardRef<ChatController, ProbeProps>(function Probe(props, ref) {
  const chat = useChat(props.config, props.openChat);
  useImperativeHandle(ref, () => chat, [chat]);
  return <text>{chat.state.phase}</text>;
});

describe("useChat", () => {
  test("routes a pending approval to the UI and resolves the tool request", async () => {
    const approval: ToolApprovalRequest = {
      callId: asToolCallId("call-approval"),
      toolName: "delete",
      display: 'Delete file "build.log"',
      reason: "File deletion is destructive.",
    };
    let provider: ToolApprovalProvider | undefined;
    const agent: ChatAgent = {
      async run(_input, options) {
        options?.onEvent?.({
          type: AgentEventType.ToolStart,
          step: 1,
          callId: approval.callId,
          name: approval.toolName,
        });
        options?.onEvent?.({
          type: AgentEventType.ToolApprovalRequested,
          step: 1,
          approval,
        });
        const outcome = await provider?.request(approval, {
          signal: options?.signal,
        });
        if (outcome === undefined) throw new Error("approval provider missing");
        options?.onEvent?.({
          type: AgentEventType.ToolApprovalResolved,
          step: 1,
          approval,
          outcome,
        });
        return completed("approved");
      },
    };
    const openChat: ChatOpener = async (options) => {
      provider = options.approvalProvider;
      return {
        chat: new ChatSession(agent, { onEvent: options.onEvent }),
        sessionId: "session-approval",
      };
    };
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe ref={ref} config={testConfig()} openChat={openChat} />,
      { width: 60, height: 8 },
    );

    try {
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = ref.current?.send("delete build.log");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(ref.current?.state.pendingApprovals).toHaveLength(1);

      await act(async () => {
        ref.current?.resolveApproval(true);
        await sending;
      });
      expect(ref.current?.state.pendingApprovals).toHaveLength(0);
      expect(ref.current?.state.items.find((item) => item.kind === "tool")).toMatchObject({
        status: "running",
      });
    } finally {
      setup.renderer.destroy();
    }
  });

  test("aborting a pending approval clears its UI request and resolver", async () => {
    const approval: ToolApprovalRequest = {
      callId: asToolCallId("call-abort-approval"),
      toolName: "delete",
      display: 'Delete file "build.log"',
      reason: "File deletion is destructive.",
    };
    let provider: ToolApprovalProvider | undefined;
    const agent: ChatAgent = {
      async run(_input, options) {
        options?.onEvent?.({
          type: AgentEventType.ToolStart,
          step: 1,
          callId: approval.callId,
          name: approval.toolName,
        });
        options?.onEvent?.({
          type: AgentEventType.ToolApprovalRequested,
          step: 1,
          approval,
        });
        const outcome = await provider?.request(approval, {
          signal: options?.signal,
        });
        if (outcome === undefined) throw new Error("approval provider missing");
        options?.onEvent?.({
          type: AgentEventType.ToolApprovalResolved,
          step: 1,
          approval,
          outcome,
        });
        return {
          status: AgentStatus.Aborted,
          messages: [{ role: "user", content: "delete build.log" }],
          output: "Run aborted.",
          steps: 1,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      },
    };
    const openChat: ChatOpener = async (options) => {
      provider = options.approvalProvider;
      return {
        chat: new ChatSession(agent, { onEvent: options.onEvent }),
        sessionId: "session-aborted-approval",
      };
    };
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe ref={ref} config={testConfig()} openChat={openChat} />,
      { width: 60, height: 8 },
    );

    try {
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = ref.current?.send("delete build.log");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(ref.current?.state.pendingApprovals).toHaveLength(1);
      expect(ref.current?.state.items.find((item) => item.kind === "tool")).toMatchObject({
        status: "awaiting-approval",
      });

      await act(async () => {
        ref.current?.abort();
        await sending;
      });
      expect(ref.current?.state.pendingApprovals).toHaveLength(0);
      expect(ref.current?.state.items.find((item) => item.kind === "tool")).toMatchObject({
        status: "declined",
      });
      await act(() => ref.current?.resolveApproval(true));
      expect(ref.current?.state.pendingApprovals).toHaveLength(0);
    } finally {
      setup.renderer.destroy();
    }
  });

  test("an abort while opening prevents the first turn from starting", async () => {
    let runCalls = 0;
    const agent: ChatAgent = {
      async run() {
        runCalls += 1;
        return completed("should not run");
      },
    };

    let release:
      | ((result: { chat: ChatSession; sessionId: string }) => void)
      | undefined;
    const openChat: ChatOpener = () =>
      new Promise((resolve) => {
        release = resolve;
      });

    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe ref={ref} config={testConfig()} openChat={openChat} />,
      { width: 60, height: 8 },
    );

    try {
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = ref.current?.send("read the agent");
        await Promise.resolve();
      });
      await setup.renderOnce();

      await act(() => {
        ref.current?.abort();
      });

      await act(async () => {
        release?.({ chat: new ChatSession(agent), sessionId: "session-1" });
        await sending;
      });
      await setup.renderOnce();

      expect(runCalls).toBe(0);
      expect(ref.current?.state.phase).toBe("aborted");
      expect(ref.current?.state.items.at(-1)).toMatchObject({
        kind: "notice",
        tone: "warning",
        text: "cancelled before the turn started",
      });
    } finally {
      setup.renderer.destroy();
    }
  });
});
