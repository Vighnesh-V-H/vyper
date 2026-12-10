import { ERROR_MESSAGES, SessionLogError } from "../errors";
import { AgentStatus } from "../types/agent";
import type {
  AgentEventHandler,
  AgentResult,
  AgentRunOptions,
} from "../types/agent";
import type { TurnId } from "../types/ids";
import type { Message } from "../types/message";
import type {
  ChatAgent,
  SessionSnapshot,
} from "../types/session";
import { SessionEventType } from "../types/session";
import { ToolExecutionErrorKind } from "../types/tools";
import type { SessionLog } from "./log";
import { SessionRecorder } from "./recorder";

export interface ChatSessionOptions {
  /** Extra per-session observer; the agent keeps its own observers. */
  readonly onEvent?: AgentEventHandler;
  /** Injectable turn-id factory for deterministic tests. */
  readonly createTurnId?: () => TurnId;
}

export interface ChatSessionOpenOptions extends ChatSessionOptions {
  readonly agent: ChatAgent;
  /** An opened, validated session log. */
  readonly session: SessionLog;
  /**
   * Resume the partial history of a turn interrupted by a crash. Defaults to
   * true. Set false to retract such a turn and start from the last committed
   * conversation instead.
   */
  readonly recoverInterruptedTurns?: boolean;
}

/**
 * A summary injected into a previous request is merged with the following user
 * message, so it is present at the start of the first user message. Detecting
 * that prevents injecting the same summary again after every reopen.
 */
function containsSummary(
  messages: readonly Message[],
  summary: string,
): boolean {
  const mergedPrefix = `${summary}\n\n`;
  return messages.some(
    (message) =>
      message.role === "user" &&
      (message.content === summary || message.content.startsWith(mergedPrefix)),
  );
}

/**
 * Turn an interrupted turn into committed partial history. Responses and tool
 * results are already durable; calls without a result get a synthetic error so
 * the next request still has a valid assistant/tool pairing.
 */
async function recoverInterruptedTurn(
  session: SessionLog,
  snapshot: SessionSnapshot,
): Promise<readonly Message[]> {
  const turn = snapshot.interruptedTurn;
  if (turn === undefined) {
    if (snapshot.interruptedTurnId !== undefined) {
      await session.retractTurn(snapshot.interruptedTurnId, "interrupted turn");
      await session.flush();
    }
    return snapshot.messages;
  }

  for (const missing of turn.missingToolCalls) {
    await session.append({
      type: SessionEventType.ToolCompleted,
      turnId: turn.turnId,
      step: missing.step,
      result: {
        callId: missing.callId,
        name: missing.name,
        content: ERROR_MESSAGES.tools.interruptedBeforeResult,
        isError: true,
        errorKind: ToolExecutionErrorKind.Execution,
        durationMs: 0,
      },
    });
  }

  const messages = [...snapshot.messages, ...turn.messages];
  await session.finishTurn(turn.turnId, {
    status: AgentStatus.Aborted,
    messages,
  });
  await session.flush();
  return messages;
}

/**
 * Tracks conversation history across agent runs.
 *
 * The agent loop is stateless: each run receives a conversation and returns
 * the next one. This session feeds that result back in as the starting point
 * for the following turn.
 *
 * Completed and max-steps turns are committed. Aborted turns commit the
 * partial conversation they reached, so a cancelled turn keeps its prompt and
 * any assistant text or tool results recorded before cancellation. Failed
 * turns are retracted from projection while their records remain in storage.
 *
 * A session created with `open()` also records the full turn lifecycle through
 * a `SessionRecorder`, and resumes the last committed conversation from the
 * log.
 */
export class ChatSession {
  readonly #agent: ChatAgent;
  readonly #onEvent: AgentEventHandler | undefined;
  #session: SessionLog | undefined;
  #recorder: SessionRecorder | undefined;
  #messages: readonly Message[] = [];
  #pendingSummary: string | undefined;
  #controller: AbortController | undefined;
  #resetting = false;

  constructor(agent: ChatAgent, options: ChatSessionOptions = {}) {
    this.#agent = agent;
    this.#onEvent = options.onEvent;
  }

  /** Open a persisted session, resuming its last committed conversation. */
  static async open(options: ChatSessionOpenOptions): Promise<ChatSession> {
    const session = new ChatSession(options.agent, options);
    session.#session = options.session;
    session.#recorder = new SessionRecorder({
      log: options.session,
      ...(options.createTurnId === undefined
        ? {}
        : { createTurnId: options.createTurnId }),
    });

    const snapshot = await options.session.snapshot();
    // A crash leaves an open turn between TurnStarted and TurnFinished. Resume
    // its recorded progress by default; the old retraction behavior remains
    // available for callers that prefer to discard it.
    if (
      snapshot.interruptedTurnId !== undefined &&
      options.recoverInterruptedTurns === false
    ) {
      await options.session.retractTurn(
        snapshot.interruptedTurnId,
        "interrupted turn",
      );
      await options.session.flush();
      session.#messages = snapshot.messages;
    } else {
      session.#messages = await recoverInterruptedTurn(
        options.session,
        snapshot,
      );
    }
    // A compaction can leave the conversation only in its summary. Carry that
    // summary into the first request after resuming instead of dropping it,
    // unless a previous request already committed it into the conversation.
    session.#pendingSummary =
      snapshot.summary !== undefined &&
      snapshot.summary.length > 0 &&
      !containsSummary(session.#messages, snapshot.summary)
        ? snapshot.summary
        : undefined;
    return session;
  }

  /** Identifier of the backing session log, when persisted. */
  get sessionId() {
    return this.#session?.sessionId;
  }

  /** True when this session records to a durable log. */
  get isPersistent(): boolean {
    return this.#session !== undefined;
  }

  /** Conversation committed by the last successful turn. */
  get messages(): readonly Message[] {
    return this.#messages;
  }

  /** True while a turn is awaiting the agent. */
  get isRunning(): boolean {
    return this.#controller !== undefined;
  }

  /** Abort the in-flight turn, if any. */
  abort(): void {
    this.#controller?.abort();
  }

  /** Forget the committed conversation and append a reset marker when durable. */
  async reset(): Promise<void> {
    if (this.#controller !== undefined) {
      throw new SessionLogError(ERROR_MESSAGES.chat.resetWhileRunning);
    }
    if (this.#resetting) {
      throw new SessionLogError(ERROR_MESSAGES.chat.resetInProgress);
    }

    // Block new turns before awaiting the durable marker. Otherwise a turn
    // could capture the old messages and save them after the reset.
    this.#resetting = true;
    try {
      if (this.#recorder !== undefined) await this.#recorder.reset();
      this.#messages = [];
      this.#pendingSummary = undefined;
    } finally {
      this.#resetting = false;
    }
  }

  /** Run one user turn and commit its history when it completes. */
  async ask(prompt: string): Promise<AgentResult> {
    if (this.#resetting) {
      throw new SessionLogError(ERROR_MESSAGES.chat.resetInProgress);
    }
    if (this.#controller !== undefined) {
      throw new SessionLogError(ERROR_MESSAGES.chat.turnInProgress);
    }

    const controller = new AbortController();
    this.#controller = controller;
    const previous = this.#messages;
    const summary = this.#pendingSummary;
    // A string starts a fresh conversation; later turns pass the whole history
    // so the agent can validate and plan against prior tool calls. A pending
    // compaction summary is prepended as user context for the next request.
    const input: string | readonly Message[] =
      summary === undefined
        ? previous.length === 0
          ? prompt
          : [...previous, { role: "user", content: prompt }]
        : [
            { role: "user", content: summary },
            ...previous,
            { role: "user", content: prompt },
          ];

    try {
      const interceptor =
        this.#recorder === undefined
          ? undefined
          : await this.#recorder.start(prompt);
      const runOptions: AgentRunOptions = {
        signal: controller.signal,
        ...(interceptor === undefined ? {} : { interceptors: [interceptor] }),
        ...(this.#onEvent === undefined ? {} : { onEvent: this.#onEvent }),
      };

      const result = await this.#agent.run(input, runOptions);
      const committedResult: AgentResult =
        result.status === AgentStatus.Aborted &&
        result.messages.length === 0 &&
        previous.length > 0
          ? { ...result, messages: previous }
          : result;
      // Record before committing in-memory history: if durability fails, the
      // session must not advance past what is actually stored.
      if (this.#recorder !== undefined)
        await this.#recorder.finish(committedResult);
      if (committedResult.status !== AgentStatus.Error) {
        // An aborted turn advances to the partial conversation it reached so
        // the next request (and the next process) can continue from it.
        this.#messages = committedResult.messages;
        // Keep a saved summary pending until it is present in committed
        // history. An aborted/custom agent may return a snapshot that omitted
        // the injected summary entirely.
        if (
          summary !== undefined &&
          containsSummary(committedResult.messages, summary)
        ) {
          this.#pendingSummary = undefined;
        }
      }
      return committedResult;
    } catch (error) {
      if (this.#recorder !== undefined) await this.#recorder.fail(error);
      throw error;
    } finally {
      if (this.#controller === controller) this.#controller = undefined;
    }
  }

  /** Flush and close the backing log, when present. Idempotent. */
  async close(): Promise<void> {
    if (this.#controller !== undefined) {
      throw new SessionLogError(ERROR_MESSAGES.chat.closeWhileRunning);
    }
    if (this.#resetting) {
      throw new SessionLogError(ERROR_MESSAGES.chat.closeWhileResetting);
    }
    if (this.#session !== undefined) await this.#session.close();
  }
}
