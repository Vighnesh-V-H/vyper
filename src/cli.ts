import { createInterface } from "node:readline/promises";
import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Agent } from "./agent/agent";
import { ChatSession } from "./session/chat";
import { FullHistoryContext } from "./context/full-history";
import {
  ConfigurationError,
  ERROR_MESSAGES,
  MissingApiKeyError,
  errorMessage,
} from "./errors";
import { FileEventLog } from "./event-log/file";
import { GeminiModel } from "./providers/gemini";
import {
  listSessions as listSessionSummaries,
  resolveSessionId,
} from "./session/catalog";
import type { SessionSummary } from "./session/catalog";
import { SessionEventCodec } from "./session/codec";
import { SessionLog } from "./session/log";
import { selectionWindow, sessionPickerAction } from "./session/picker";
import { clockTool } from "./tools/builtin/clock";
import { createToolRegistry } from "./tools/discovery";
import { AgentEventType, AgentStatus } from "./types/agent";
import type { AgentEvent, AgentResult } from "./types/agent";
import { asSessionId } from "./types/ids";
import type { SessionId } from "./types/ids";
import type { SessionEvent } from "./types/session";

const DEFAULT_MODEL = "gemini-2.5-flash";
const MAX_STEPS = 12;
const DEFAULT_SESSION_DIRECTORY = resolve(
  homedir(),
  ".vyper",
  "agent",
  "sessions",
);
const EXIT_COMMANDS = new Set(["/exit", "/quit"]);
const RESET_COMMANDS = new Set(["/new", "/clear"]);
const RESUME_COMMAND = "/resume";

interface OpenedChat {
  readonly chat: ChatSession;
  readonly sessionId: SessionId;
}

interface InteractiveDependencies {
  readonly sessionDirectory: string;
  openChat(firstPrompt: string, forceNew?: boolean): Promise<OpenedChat>;
  resolveSession(query: string): Promise<SessionId>;
  openSession(sessionId: SessionId): Promise<OpenedChat>;
  listSessions(): Promise<readonly SessionSummary[]>;
}

export async function main(): Promise<void> {
  const apiKeyVariable = "GOOGLE_GENERATIVE_AI_API_KEY";
  const apiKey = process.env[apiKeyVariable]?.trim();
  if (apiKey === undefined || apiKey.length === 0) {
    throw new MissingApiKeyError(apiKeyVariable);
  }

  const invocation = parseCliInvocation(process.argv.slice(2));
  const prompt = invocation.prompt;
  const model = process.env.GEMINI_MODEL ?? DEFAULT_MODEL;
  const instructions = [
    "You are a coding assistant working inside the user's repository.",
    "Use the provided tools to inspect files before answering.",
    "Keep answers concise and reference concrete file paths.",
    "Do not run destructive shell commands.",
  ].join("\n");

  const agent = new Agent({
    model: new GeminiModel({ apiKey, model }),
    instructions,
    tools: createToolRegistry({ tools: [clockTool] }),
    context: new FullHistoryContext(),
    cwd: process.cwd(),
    maxSteps: MAX_STEPS,
    onEvent: printEvent,
  });

  const sessionDirectory = resolveSessionDirectory(
    process.cwd(),
    process.env.VYPER_SESSION_DIR,
  );
  const codec = new SessionEventCodec();
  const configuredSessionId = process.env.VYPER_SESSION_ID?.trim();
  const openSession = async (sessionId: SessionId): Promise<OpenedChat> => {
    const session = await SessionLog.open({
      log: new FileEventLog<SessionEvent>({
        directory: sessionDirectory,
        codec,
      }),
      codec,
      sessionId,
      model,
      instructions,
      cwd: process.cwd(),
      appConfig: {
        maxSteps: MAX_STEPS,
        preserveFullHistory: true,
      },
    });
    try {
      const chat = await ChatSession.open({ agent, session });
      return { chat, sessionId };
    } catch (error) {
      await session.close().catch(() => {
        // The open failure is the useful one.
      });
      throw error;
    }
  };
  const openChat = async (
    firstPrompt: string,
    forceNew = false,
  ): Promise<OpenedChat> => {
    const sessionId = asSessionId(
      !forceNew && configuredSessionId
        ? configuredSessionId
        : createPromptSessionId(firstPrompt),
    );
    const opened = await openSession(sessionId);
    if (process.stdin.isTTY && opened.chat.messages.length > 0) {
      console.log(
        `Resumed session "${sessionId}" with ${opened.chat.messages.length} messages.`,
      );
    }
    return opened;
  };
  const dependencies: InteractiveDependencies = {
    sessionDirectory,
    openChat,
    resolveSession: (query) =>
      resolveSessionId({ directory: sessionDirectory, codec, query }),
    openSession,
    listSessions: () =>
      listSessionSummaries({ directory: sessionDirectory, codec }),
  };

  if (invocation.resumeSessionId !== undefined) {
    const sessionId = await dependencies.resolveSession(
      invocation.resumeSessionId,
    );
    const opened = await dependencies.openSession(sessionId);
    console.log(
      `Resumed session "${sessionId}" with ${opened.chat.messages.length} messages.`,
    );
    if (prompt.length > 0) {
      try {
        await runOnce(opened.chat, prompt);
      } finally {
        await opened.chat.close();
      }
    } else {
      await runInteractive(dependencies, opened);
    }
    return;
  }

  if (prompt.length > 0) {
    const { chat } = await openChat(prompt);
    try {
      await runOnce(chat, prompt);
    } finally {
      await chat.close();
    }
    return;
  }

  await runInteractive(dependencies);
}

/** Create a filesystem-safe, unique session id whose prefix comes from its first prompt. */
export function createPromptSessionId(
  prompt: string,
  timestamp = Date.now(),
): string {
  const slug = prompt
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return `${slug || "chat"}-${timestamp}-${randomUUID().slice(0, 8)}`;
}

export interface CliInvocation {
  readonly prompt: string;
  /** Set by `--resume <id>`; resolved against the session catalog before use. */
  readonly resumeSessionId?: string;
}

/** Parse the small CLI surface without treating ordinary prompts as flags. */
export function parseCliInvocation(
  argv: readonly string[],
): CliInvocation {
  const first = argv[0];
  if (first === "--resume" || first === "-r") {
    const resumeSessionId = argv[1]?.trim();
    if (resumeSessionId === undefined || resumeSessionId.length === 0) {
      throw new ConfigurationError(
        ERROR_MESSAGES.configuration.resumeRequiresSessionId,
      );
    }
    return {
      resumeSessionId,
      prompt: argv.slice(2).join(" ").trim(),
    };
  }
  return { prompt: argv.join(" ").trim() };
}

/**
 * Parse `/resume` and `/resume <id or prefix>`. Returns `undefined` for any
 * other input, including prompts that merely start with the word.
 */
export function parseResumeQuery(line: string): string | undefined {
  const trimmed = line.trim();
  const match = /^\/resume(?:\s+(.*))?$/i.exec(trimmed);
  if (match === null) return undefined;
  return (match[1] ?? "").trim();
}

/**
 * Resolve the project-scoped durable session directory. The explicit override
 * retains its historical project-relative behavior; the default uses a
 * per-user session layout.
 */
export function resolveSessionDirectory(
  cwd: string,
  override: string | undefined,
): string {
  const configured = override?.trim();
  if (configured) return resolve(cwd, configured);
  const projectPath = resolve(cwd);
  const projectKey = createHash("sha256").update(projectPath).digest("hex");
  return resolve(DEFAULT_SESSION_DIRECTORY, projectKey);
}

/** Non-interactive mode: one prompt from argv, then exit. */
async function runOnce(chat: ChatSession, prompt: string): Promise<void> {
  const stopOnInterrupt = (): void => chat.abort();
  process.once("SIGINT", stopOnInterrupt);

  try {
    const result = await chat.ask(prompt);
    reportOneShotResult(result);
  } finally {
    process.off("SIGINT", stopOnInterrupt);
  }
}

/**
 * Interactive mode: keep reading prompts and carry the conversation forward.
 *
 * Each turn hands the previous result's messages back to the agent. Ctrl+C
 * aborts the current turn while it runs, and exits while waiting for input.
 */
async function runInteractive(
  dependencies: InteractiveDependencies,
  initial?: OpenedChat,
): Promise<void> {
  let current: ChatSession | undefined = initial?.chat;
  const onInterrupt = (): void => {
    if (current?.isRunning) {
      current.abort();
      return;
    }
    process.exit(130);
  };
  process.on("SIGINT", onInterrupt);

  if (process.stdin.isTTY) {
    console.log(
      `vyper chat. Type /exit to quit, /new to start a separate chat, ${RESUME_COMMAND} to load a saved session.`,
    );
  }

  let forceNew = false;
  try {
    while (true) {
      const line = await readPrompt();
      if (line === null) break;

      const prompt = line.trim();
      if (prompt.length === 0) continue;

      const command = prompt.toLowerCase();
      if (EXIT_COMMANDS.has(command)) break;
      if (RESET_COMMANDS.has(command)) {
        if (current !== undefined) {
          await current.close();
          current = undefined;
        }
        forceNew = true;
        console.log("Started a new chat.");
        continue;
      }

      const resumeQuery = parseResumeQuery(prompt);
      if (resumeQuery !== undefined) {
        try {
          let sessionId: SessionId;
          if (resumeQuery.length === 0) {
            const sessions = await dependencies.listSessions();
            const selected = await pickSession(
              dependencies.sessionDirectory,
              sessions,
            );
            if (selected === undefined) continue;
            sessionId = selected.sessionId;
          } else {
            sessionId = await dependencies.resolveSession(resumeQuery);
          }

          if (current?.sessionId === sessionId) {
            console.log(`Session "${sessionId}" is already open.`);
          } else {
            const opened = await dependencies.openSession(sessionId);
            const previous = current;
            current = opened.chat;
            if (previous !== undefined) {
              try {
                await previous.close();
              } catch (error) {
                current = previous;
                await opened.chat.close().catch(() => {
                  // The close failure is the useful one.
                });
                throw error;
              }
            }
            console.log(
              `Resumed session "${sessionId}" with ${opened.chat.messages.length} messages.`,
            );
          }
          forceNew = false;
        } catch (error) {
          console.error(errorMessage(error));
        }
        continue;
      }

      try {
        if (current === undefined) {
          const opened = await dependencies.openChat(prompt, forceNew);
          current = opened.chat;
          forceNew = false;
        }
        const result = await current.ask(prompt);
        reportTurnResult(result);
      } catch (error) {
        console.error(errorMessage(error));
      }
    }
  } finally {
    process.off("SIGINT", onInterrupt);
    if (current !== undefined) await current.close();
  }
}

function printSessionList(
  directory: string,
  sessions: readonly SessionSummary[],
): void {
  if (sessions.length === 0) {
    console.log(`No saved sessions in ${directory}.`);
    return;
  }

  console.log("Saved sessions (newest first):");
  for (const session of sessions) {
    const prompt =
      session.lastPrompt === undefined
        ? ""
        : `  ${singleLine(session.lastPrompt, 64)}`;
    console.log(
      `  ${session.sessionId}  ${session.messageCount} msg  ${formatSessionTime(session.updatedAt)}${prompt}`,
    );
  }
  console.log(
    `Use ${RESUME_COMMAND} <id or unique prefix> to continue one.`,
  );
}

function singleLine(value: string, maxLength: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function formatSessionTime(timestamp: number): string {
  return `${new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/**
 * Ask for a session when `/resume` has no argument. A TTY gets an arrow-key
 * picker; piped input keeps the historical printed list so scripts do not hang.
 */
async function pickSession(
  directory: string,
  sessions: readonly SessionSummary[],
): Promise<SessionSummary | undefined> {
  if (sessions.length === 0) {
    console.log(`No saved sessions in ${directory}.`);
    return undefined;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    printSessionList(directory, sessions);
    return undefined;
  }
  return runSessionPicker(sessions);
}

function fitSessionLine(value: string, width: number): string {
  if (width <= 0) return "";
  if (value.length <= width) return value;
  return `${value.slice(0, Math.max(0, width - 1))}…`;
}

/**
 * Full-screen alternate-buffer picker. The transcript is restored when the
 * picker exits, so a cancel never leaves the session list in the chat.
 */
function runSessionPicker(
  sessions: readonly SessionSummary[],
): Promise<SessionSummary | undefined> {
  const input = process.stdin;
  const output = process.stdout;
  emitKeypressEvents(input);
  const wasRaw = input.isRaw === true;
  input.setRawMode(true);
  input.resume();
  output.write("\x1b[?1049h\x1b[?25l");

  return new Promise((resolve) => {
    let selected = 0;
    let settled = false;

    function finish(value: SessionSummary | undefined): void {
      if (settled) return;
      settled = true;
      input.off("keypress", onKeypress);
      input.setRawMode(wasRaw);
      output.write("\x1b[?25h\x1b[?1049l");
      resolve(value);
    }

    function render(): void {
      const rows = output.rows ?? 24;
      const columns = output.columns ?? 80;
      const capacity = Math.max(1, rows - 5);
      const window = selectionWindow(sessions.length, selected, capacity);
      const lines = [
        `Saved sessions (${sessions.length})`,
        "↑/↓ select · enter resume · esc cancel",
        "",
      ];

      for (let index = window.start; index < window.end; index += 1) {
        const session = sessions[index];
        if (session === undefined) continue;
        const marker = index === selected ? "❯" : " ";
        const prompt =
          session.lastPrompt === undefined
            ? ""
            : ` · ${singleLine(session.lastPrompt, 40)}`;
        lines.push(
          fitSessionLine(
            `${marker} ${session.sessionId} · ${session.messageCount} msg · ${formatSessionTime(session.updatedAt)}${prompt}`,
            columns,
          ),
        );
      }

      if (window.start > 0 || window.end < sessions.length) {
        lines.push(`  ${selected + 1} of ${sessions.length}`);
      }
      output.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
    }

    function move(delta: number): void {
      selected = (selected + delta + sessions.length) % sessions.length;
      render();
    }

    function onKeypress(_value: string, key: Key): void {
      switch (sessionPickerAction(key)) {
        case "up":
          move(-1);
          return;
        case "down":
          move(1);
          return;
        case "select":
          finish(sessions[selected]);
          return;
        case "cancel":
          finish(undefined);
          return;
        case "ignore":
          return;
      }
    }

    input.on("keypress", onKeypress);
    render();
  });
}

/**
 * Read one line. A fresh interface per turn leaves stdin in normal mode while
 * the agent runs, so Ctrl+C reaches the process interrupt handler.
 */
async function readPrompt(): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const interrupted = new Promise<null>((resolve) => {
      rl.once("SIGINT", () => resolve(null));
    });
    const closed = new Promise<null>((resolve) => {
      rl.once("close", () => resolve(null));
    });
    return await Promise.race([rl.question("> "), interrupted, closed]);
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

function printEvent(event: AgentEvent): void {
  switch (event.type) {
    case AgentEventType.ToolStart:
      console.error(`tool: ${event.name}`);
      break;
    case AgentEventType.ToolResult:
      console.error(
        `tool: ${event.result.name} ${event.result.isError ? "failed" : "done"} (${event.result.durationMs}ms)`,
      );
      break;
    case AgentEventType.Warning:
      console.error(`warning (${event.stage}): ${event.error.message}`);
      break;
    case AgentEventType.Error:
      console.error(`error (${event.stage}): ${event.error.message}`);
      break;
  }
}

function reportOneShotResult(result: AgentResult): void {
  if (result.status === AgentStatus.Error) {
    console.error(`Agent failed at ${result.stage}: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (result.status === AgentStatus.Aborted) {
    console.error(ERROR_MESSAGES.agent.runAborted);
    process.exitCode = 130;
    return;
  }

  console.log(result.output);
  if (result.status === AgentStatus.MaxSteps) {
    console.error(`Stopped after ${result.steps} model calls.`);
    process.exitCode = 1;
  }
}

function reportTurnResult(result: AgentResult): void {
  switch (result.status) {
    case AgentStatus.Completed:
      if (result.output.length > 0) console.log(result.output);
      return;
    case AgentStatus.MaxSteps:
      if (result.output.length > 0) console.log(result.output);
      console.error(`Stopped after ${result.steps} model calls.`);
      return;
    case AgentStatus.Aborted:
      console.error(ERROR_MESSAGES.agent.runAborted);
      return;
    case AgentStatus.Error:
      console.error(`Agent failed at ${result.stage}: ${result.error.message}`);
      return;
  }
}
