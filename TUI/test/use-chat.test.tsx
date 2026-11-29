import { describe, expect, test } from "bun:test";
import { createRef, forwardRef, useImperativeHandle } from "react";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import { MemoryEventLog } from "../../src/event-log/memory";
import { SessionLog } from "../../src/session/log";
import { SessionEventType } from "../../src/types/session";
import type { SessionEvent } from "../../src/types/session";
import { ChatSession } from "../../src/session/chat";
import type { SessionSummary } from "../../src/session/catalog";
import { AgentStatus } from "../../src/types/agent";
import type { AgentResult } from "../../src/types/agent";
import { asSessionId, asTurnId } from "../../src/types/ids";
import type { SessionId } from "../../src/types/ids";
import type { Message } from "../../src/types/message";
import type { ChatAgent } from "../../src/types/session";
import type { ToolCatalog } from "../../src/types/tools";
import type {
  ChatController,
  ChatDependencies,
  ChatOpener,
} from "../src/chat/use-chat";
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
    model: "test-model",
    apiKey: "test-key",
    instructions: "test instructions",
    maxSteps: 4,
    toolConcurrency: 1,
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
  readonly dependencies?: ChatDependencies;
}

const Probe = forwardRef<ChatController, ProbeProps>(function Probe(props, ref) {
  const chat = useChat(props.config, props.openChat, props.dependencies);
  useImperativeHandle(ref, () => chat, [chat]);
  return <text>{chat.state.phase}</text>;
});

interface SavedChat {
  readonly chat: ChatSession;
  readonly runs: (string | readonly Message[])[];
}

/** A durable session with one committed turn, reopened for resume tests. */
async function savedChat(
  messages: readonly Message[],
  sessionId = "saved-session",
): Promise<SavedChat> {
  const runs: (string | readonly Message[])[] = [];
  const agent: ChatAgent = {
    async run(input) {
      runs.push(input);
      const prior: Message[] =
        typeof input === "string"
          ? [{ role: "user", content: input }]
          : [...input];
      return {
        status: AgentStatus.Completed,
        messages: [
          ...prior,
          { role: "assistant", content: "continued" },
        ],
        output: "continued",
        steps: 1,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  const session = await SessionLog.open({
    log: new MemoryEventLog<SessionEvent>(),
    sessionId: asSessionId(sessionId),
    model: "test-model",
    cwd: "/work",
  });
  const turnId = asTurnId("turn-1");
  await session.append({
    type: SessionEventType.TurnStarted,
    turnId,
    prompt: "hello",
  });
  await session.finishTurn(turnId, {
    status: AgentStatus.Completed,
    messages: [...messages],
  });
  return {
    chat: await ChatSession.open({ agent, session }),
    runs,
  };
}

const SESSION_SUMMARY: SessionSummary = {
  sessionId: asSessionId("saved-session"),
  createdAt: 1,
  updatedAt: 2,
  model: "test-model",
  cwd: "/work",
  messageCount: 2,
  lastPrompt: "hello",
};

describe("useChat", () => {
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

  test("resume without a query lists sessions without opening one", async () => {
    let listedDirectory = "";
    let resumeCalls = 0;
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe
        ref={ref}
        config={testConfig()}
        openChat={async () => {
          throw new Error("must not open");
        }}
        dependencies={{
          listSessions: async (directory) => {
            listedDirectory = directory;
            return [SESSION_SUMMARY];
          },
          resumeChat: async () => {
            resumeCalls += 1;
            throw new Error("must not resume");
          },
        }}
      />,
      { width: 60, height: 8 },
    );

    try {
      await act(async () => {
        await ref.current?.resume("   ");
      });

      expect(listedDirectory).toBe("/tmp/vyper-sessions");
      expect(resumeCalls).toBe(0);
      expect(ref.current?.state.resumePicker).toEqual({
        sessions: [SESSION_SUMMARY],
        selected: 0,
      });
    } finally {
      setup.renderer.destroy();
    }
  });

  test("the session picker moves the highlight and resumes the selection", async () => {
    const saved = await savedChat(
      [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
      "other-session",
    );
    const second: SessionSummary = {
      ...SESSION_SUMMARY,
      sessionId: asSessionId("other-session"),
      lastPrompt: "other prompt",
    };
    let openedId = "";
    const dependencies: ChatDependencies = {
      listSessions: async () => [SESSION_SUMMARY, second],
      resolveSession: async (query) => asSessionId(query),
      resumeChat: async ({ sessionId }) => {
        openedId = sessionId;
        return { chat: saved.chat, sessionId };
      },
    };
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe
        ref={ref}
        config={testConfig()}
        openChat={async () => {
          throw new Error("must not open a fresh session");
        }}
        dependencies={dependencies}
      />,
      { width: 60, height: 8 },
    );

    try {
      await act(async () => {
        await ref.current?.resume("");
      });
      expect(ref.current?.state.resumePicker?.selected).toBe(0);

      await act(() => {
        ref.current?.moveResumeSelection(1);
      });
      expect(ref.current?.state.resumePicker?.selected).toBe(1);

      await act(async () => {
        await ref.current?.resumeSelected();
      });

      expect(openedId).toBe("other-session");
      expect(ref.current?.state.sessionId).toBe("other-session");
      expect(ref.current?.state.resumePicker).toBeUndefined();
      expect(ref.current?.state.items[0]).toMatchObject({
        kind: "user",
        text: "hello",
      });
    } finally {
      setup.renderer.destroy();
    }
  });

  test("resume loads committed history and continues it", async () => {
    const saved = await savedChat([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    let resolved = "";
    let opens = 0;
    const dependencies: ChatDependencies = {
      resolveSession: async (query) => {
        resolved = query;
        return asSessionId("saved-session");
      },
      resumeChat: async ({ sessionId }) => {
        opens += 1;
        return { chat: saved.chat, sessionId };
      },
    };
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe
        ref={ref}
        config={testConfig()}
        openChat={async () => {
          throw new Error("must not open a fresh session");
        }}
        dependencies={dependencies}
      />,
      { width: 60, height: 8 },
    );

    try {
      await act(async () => {
        await ref.current?.resume("saved");
      });

      expect(resolved).toBe("saved");
      expect(opens).toBe(1);
      expect(ref.current?.state.sessionId).toBe("saved-session");
      expect(ref.current?.state.phase).toBe("ready");
      expect(ref.current?.state.items.slice(0, 2)).toMatchObject([
        { kind: "user", text: "hello" },
        { kind: "assistant", text: "hi" },
      ]);

      await act(async () => {
        await ref.current?.send("next");
      });

      expect(saved.runs[0]).toEqual([
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "next" },
      ]);
      expect(
        ref.current?.state.items.some(
          (item) => item.kind === "assistant" && item.text === "continued",
        ),
      ).toBe(true);

      await act(async () => {
        await ref.current?.resume("saved");
      });

      expect(opens).toBe(1);
      expect(ref.current?.state.items.at(-1)).toMatchObject({
        kind: "notice",
        text: "session saved-session is already open",
      });
    } finally {
      setup.renderer.destroy();
    }
  });

  test("resume reports a resolution failure without opening a session", async () => {
    let opens = 0;
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe
        ref={ref}
        config={testConfig()}
        openChat={async () => {
          throw new Error("must not open");
        }}
        dependencies={{
          resolveSession: async () => {
            throw new Error('No saved session matches "nope"');
          },
          resumeChat: async ({ sessionId }) => {
            opens += 1;
            return { chat: new ChatSession({ async run() { return completed("x"); } }), sessionId };
          },
        }}
      />,
      { width: 60, height: 8 },
    );

    try {
      await act(async () => {
        await ref.current?.resume("nope");
      });

      expect(opens).toBe(0);
      expect(ref.current?.state.phase).toBe("failed");
      expect(ref.current?.state.error).toContain("No saved session matches");
    } finally {
      setup.renderer.destroy();
    }
  });

  test("an abort while resolving prevents the resume from opening", async () => {
    let release: ((sessionId: SessionId) => void) | undefined;
    let opens = 0;
    const ref = createRef<ChatController>();
    const setup = await testRender(
      <Probe
        ref={ref}
        config={testConfig()}
        openChat={async () => {
          throw new Error("must not open");
        }}
        dependencies={{
          resolveSession: () =>
            new Promise<SessionId>((resolve) => {
              release = resolve;
            }),
          resumeChat: async ({ sessionId }) => {
            opens += 1;
            return {
              chat: new ChatSession({ async run() { return completed("x"); } }),
              sessionId,
            };
          },
        }}
      />,
      { width: 60, height: 8 },
    );

    try {
      let resuming: Promise<void> | undefined;
      await act(async () => {
        resuming = ref.current?.resume("saved");
        await Promise.resolve();
      });
      expect(ref.current?.state.phase).toBe("running");

      await act(() => {
        ref.current?.abort();
      });
      await act(async () => {
        release?.(asSessionId("saved-session"));
        await resuming;
      });

      expect(opens).toBe(0);
      expect(ref.current?.state.phase).toBe("aborted");
    } finally {
      setup.renderer.destroy();
    }
  });
});
