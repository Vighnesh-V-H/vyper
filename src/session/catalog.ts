import { readdir } from "node:fs/promises";
import {
  ERROR_MESSAGES,
  SessionLogError,
  toError,
} from "../errors";
import { readFileEventLog } from "../event-log/file";
import { asEventLogStreamId, asSessionId } from "../types/ids";
import type { SessionId } from "../types/ids";
import type { Message } from "../types/message";
import type { SessionEvent } from "../types/session";
import { SessionEventType } from "../types/session";
import { SessionEventCodec } from "./codec";
import { replaySession } from "./log";

const SESSION_FILE_SUFFIX = ".jsonl";

/** Lightweight description of a saved session, derived from its durable log. */
export interface SessionSummary {
  readonly sessionId: SessionId;
  /** Header timestamp, in Unix epoch milliseconds. */
  readonly createdAt: number;
  /** Timestamp of the newest durable record, in Unix epoch milliseconds. */
  readonly updatedAt: number;
  readonly model: string;
  readonly cwd: string;
  /** Messages committed by the latest turn, including partial aborted turns. */
  readonly messageCount: number;
  /** Most recent user prompt when one is committed, else the latest turn prompt. */
  readonly lastPrompt?: string;
}

export interface SessionCatalogOptions {
  /** Directory containing one `.jsonl` file per session. */
  readonly directory: string;
  /** Injectable codec for adapters that share a different schema version. */
  readonly codec?: SessionEventCodec;
  /** Called for a log that cannot be read, so discovery can continue. */
  readonly onInvalid?: (sessionId: string, error: Error) => void;
}

export interface ResolveSessionOptions extends SessionCatalogOptions {
  /** A full session id or a unique prefix of one. */
  readonly query: string;
}

export interface SessionExistsOptions {
  readonly directory: string;
  readonly sessionId: SessionId;
  readonly codec?: SessionEventCodec;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function lastUserMessage(messages: readonly Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return message.content;
  }
  return undefined;
}

function lastTurnPrompt(
  records: readonly { readonly event: SessionEvent }[],
): string | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const event = records[index]?.event;
    if (event?.type === SessionEventType.TurnStarted) return event.prompt;
  }
  return undefined;
}

async function readSummary(
  directory: string,
  sessionId: SessionId,
  codec: SessionEventCodec,
): Promise<SessionSummary | undefined> {
  const records = await readFileEventLog({
    directory,
    streamId: asEventLogStreamId(sessionId),
    codec,
  });
  if (records === undefined || records.length === 0) return undefined;

  const snapshot = replaySession(sessionId, records);
  const header = snapshot.header;
  if (header === undefined) return undefined;

  const lastPrompt =
    lastUserMessage(snapshot.messages) ?? lastTurnPrompt(records);
  return {
    sessionId,
    createdAt: header.timestamp,
    updatedAt: records.at(-1)?.timestamp ?? header.timestamp,
    model: header.model,
    cwd: header.cwd,
    messageCount: snapshot.messages.length,
    ...(lastPrompt === undefined ? {} : { lastPrompt }),
  };
}

/**
 * List saved sessions newest first.
 *
 * Discovery is read-only: it never takes the writer lock and never creates a
 * session file. A malformed log is reported through `onInvalid` and skipped so
 * one corrupt session cannot make every other session unavailable.
 */
export async function listSessions(
  options: SessionCatalogOptions,
): Promise<readonly SessionSummary[]> {
  const codec = options.codec ?? new SessionEventCodec();
  let entries;
  try {
    entries = await readdir(options.directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }

  const sessions: SessionSummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(SESSION_FILE_SUFFIX)) {
      continue;
    }

    let sessionId: string;
    try {
      sessionId = decodeURIComponent(
        entry.name.slice(0, -SESSION_FILE_SUFFIX.length),
      );
    } catch {
      continue;
    }
    if (sessionId.length === 0) continue;

    try {
      const summary = await readSummary(
        options.directory,
        asSessionId(sessionId),
        codec,
      );
      if (summary !== undefined) sessions.push(summary);
    } catch (error) {
      options.onInvalid?.(sessionId, toError(error));
    }
  }

  sessions.sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    return left.sessionId < right.sessionId
      ? -1
      : left.sessionId > right.sessionId
        ? 1
        : 0;
  });
  return sessions;
}

/**
 * True when the session has at least one durable record. This deliberately
 * reads and validates the log instead of only checking for the file, so
 * resuming an empty or interrupted header cannot create a fresh session.
 */
export async function sessionExists(
  options: SessionExistsOptions,
): Promise<boolean> {
  const records = await readFileEventLog({
    directory: options.directory,
    streamId: asEventLogStreamId(options.sessionId),
    codec: options.codec ?? new SessionEventCodec(),
  });
  return records !== undefined && records.length > 0;
}

/**
 * Resolve an exact session id or a unique prefix. Prefix resolution is
 * convenient for the long prompt-named ids; ambiguity is reported instead of
 * silently choosing one.
 */
export async function resolveSessionId(
  options: ResolveSessionOptions,
): Promise<SessionId> {
  const query = options.query.trim();
  if (query.length === 0) {
    throw new SessionLogError(ERROR_MESSAGES.sessionCatalog.queryRequired);
  }

  const codec = options.codec ?? new SessionEventCodec();
  const exact = asSessionId(query);
  if (
    await sessionExists({
      directory: options.directory,
      sessionId: exact,
      codec,
    })
  ) {
    return exact;
  }

  const sessions = await listSessions({ ...options, codec });
  const matches = sessions.filter((session) =>
    session.sessionId.startsWith(query),
  );
  if (matches.length === 1) {
    const match = matches[0];
    if (match !== undefined) return match.sessionId;
  }
  if (matches.length > 1) {
    throw new SessionLogError(
      ERROR_MESSAGES.sessionCatalog.ambiguous(
        query,
        matches.map((session) => session.sessionId),
      ),
    );
  }
  throw new SessionLogError(ERROR_MESSAGES.sessionCatalog.notFound(query));
}
