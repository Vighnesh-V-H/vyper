import { ERROR_MESSAGES, SessionLogError } from "../errors";
import type { TokenUsage } from "../types/context";
import type { EventLogRecord } from "../types/event-log";
import type { SessionId, TurnId } from "../types/ids";
import type { Message } from "../types/message";
import { SessionEventType } from "../types/session";
import type {
  SessionEvent,
  SessionHeader,
  SessionMetadata,
  SessionMetadataChangedEvent,
  SessionModelRespondedEvent,
  SessionSnapshot,
  SessionToolCompletedEvent,
  SessionTurnFinishedEvent,
} from "../types/session";
import { omitUndefined } from "../util/omit-undefined";

/** Return the turn a session event belongs to, if it belongs to one. */
export function eventTurnId(event: SessionEvent): TurnId | undefined {
  switch (event.type) {
    case SessionEventType.TurnStarted:
    case SessionEventType.StepStarted:
    case SessionEventType.ContextPrepared:
    case SessionEventType.ModelResponded:
    case SessionEventType.ToolStarted:
    case SessionEventType.ToolCompleted:
    case SessionEventType.Warning:
    case SessionEventType.Error:
    case SessionEventType.TurnFinished:
      return event.turnId;
    default:
      return undefined;
  }
}

function applyMetadata(
  metadata: SessionMetadata,
  event: SessionMetadataChangedEvent,
): SessionMetadata {
  return omitUndefined({
    model: event.model ?? metadata.model,
    instructions:
      event.instructions === undefined
        ? metadata.instructions
        : event.instructions,
    cwd: event.cwd ?? metadata.cwd,
    appConfig:
      event.appConfig === undefined ? metadata.appConfig : event.appConfig,
  });
}

function zeroUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0 };
}

interface TurnValues {
  readonly output: string;
  readonly steps: number;
  readonly usage: TokenUsage;
  readonly responses: readonly SessionModelRespondedEvent[];
  readonly tools: readonly SessionToolCompletedEvent[];
}

interface MutableTurnValues {
  readonly responses: SessionModelRespondedEvent[];
  readonly tools: SessionToolCompletedEvent[];
}

function emptyTurnValues(): MutableTurnValues {
  return { responses: [], tools: [] };
}

function deriveTurnValues(values: MutableTurnValues | undefined): TurnValues {
  const responses = values?.responses ?? [];
  const tools = values?.tools ?? [];
  const usage = zeroUsage();
  let steps = 0;
  for (const response of responses) {
    steps = Math.max(steps, response.step);
    if (response.response.usage !== undefined) {
      usage.inputTokens += response.response.usage.inputTokens;
      usage.outputTokens += response.response.usage.outputTokens;
    }
  }

  return {
    output: responses.at(-1)?.response.text ?? "",
    steps,
    usage,
    responses,
    tools,
  };
}

/**
 * Group values by turn while replay walks the stream once. A TurnFinished then
 * checks only its own turn instead of rescanning every earlier event.
 */
function accumulateTurnValues(
  turns: Map<TurnId, MutableTurnValues>,
  event: SessionEvent,
): void {
  if (event.type === SessionEventType.ModelResponded) {
    let values = turns.get(event.turnId);
    if (values === undefined) {
      values = emptyTurnValues();
      turns.set(event.turnId, values);
    }
    values.responses.push(event);
  } else if (event.type === SessionEventType.ToolCompleted) {
    let values = turns.get(event.turnId);
    if (values === undefined) {
      values = emptyTurnValues();
      turns.set(event.turnId, values);
    }
    values.tools.push(event);
  }
}

/** Derive the committed fields of one turn from its recorded events. */
export function readTurnValues(
  events: readonly SessionEvent[],
  turnId: TurnId,
): TurnValues {
  const values = emptyTurnValues();
  for (const event of events) {
    if (
      event.type === SessionEventType.ModelResponded &&
      event.turnId === turnId
    ) {
      values.responses.push(event);
    } else if (
      event.type === SessionEventType.ToolCompleted &&
      event.turnId === turnId
    ) {
      values.tools.push(event);
    }
  }
  return deriveTurnValues(values);
}

/** Reject a TurnFinished whose snapshot disagrees with already-recorded events. */
export function assertTurnFinishedMatches(
  finished: SessionTurnFinishedEvent,
  derived: TurnValues,
): void {
  const mismatch = (
    field: string,
    expected: string,
    received: string,
  ): never => {
    throw new SessionLogError(
      ERROR_MESSAGES.sessionLog.turnFinishedMismatch(
        finished.turnId,
        field,
        expected,
        received,
      ),
    );
  };

  if (finished.steps !== derived.steps) {
    mismatch("steps", String(derived.steps), String(finished.steps));
  }
  if (finished.output !== derived.output) {
    mismatch(
      "output",
      JSON.stringify(derived.output),
      JSON.stringify(finished.output),
    );
  }
  if (
    finished.usage.inputTokens !== derived.usage.inputTokens ||
    finished.usage.outputTokens !== derived.usage.outputTokens
  ) {
    mismatch(
      "usage",
      JSON.stringify(derived.usage),
      JSON.stringify(finished.usage),
    );
  }

  const knownCalls = new Set(
    derived.responses.flatMap((response) =>
      response.response.toolCalls.map((call) => call.id),
    ),
  );
  for (const tool of derived.tools) {
    if (!knownCalls.has(tool.result.callId)) {
      mismatch(
        "toolCompleted.callId",
        "a call recorded in ModelResponded",
        tool.result.callId,
      );
    }
  }
}

function retractedTurns(records: readonly EventLogRecord<SessionEvent>[]): {
  readonly turns: ReadonlySet<TurnId>;
  readonly sequences: ReadonlySet<number>;
} {
  const bySequence = new Map<number, SessionEvent>();
  for (const record of records) bySequence.set(record.sequence, record.event);

  const turns = new Set<TurnId>();
  const sequences = new Set<number>();
  for (const record of records) {
    const event = record.event;
    if (event.type !== SessionEventType.Retraction) continue;
    const target = bySequence.get(event.retractsSequence);
    if (target === undefined) {
      throw new SessionLogError(
        ERROR_MESSAGES.sessionLog.retractionTargetMissing(
          event.retractsSequence,
        ),
      );
    }
    if (target.type === SessionEventType.Header) {
      throw new SessionLogError(
        ERROR_MESSAGES.sessionLog.retractionTargetInvalid(
          event.retractsSequence,
        ),
      );
    }
    const turnId = eventTurnId(target);
    if (turnId === undefined) {
      throw new SessionLogError(
        ERROR_MESSAGES.sessionLog.retractionTargetInvalid(
          event.retractsSequence,
        ),
      );
    }
    turns.add(turnId);
    sequences.add(event.retractsSequence);
  }
  return { turns, sequences };
}

/**
 * Rebuild the session view from durable records.
 *
 * Retractions are resolved in a first pass, so an event is excluded even when
 * its retraction was appended later. Compaction clears projection state and
 * replays only the summary plus later events; the original records remain in
 * storage. A TurnFinished snapshot is authoritative for both completed and
 * aborted turns, so partial progress survives an abort.
 */
export function replaySession(
  sessionId: SessionId,
  records: readonly EventLogRecord<SessionEvent>[],
): SessionSnapshot {
  const retracted = retractedTurns(records);
  let header: SessionHeader | undefined;
  let metadata: SessionMetadata | undefined;
  let summary: string | undefined;
  let cutoffSequence: number | undefined;
  let messages: Message[] = [];
  /** Sequence of the TurnFinished that produced the current full snapshot. */
  let messagesSequence = 0;
  let activeTurnId: TurnId | undefined;
  /** Sequence of the TurnStarted that opened the active turn. */
  let activeTurnSequence: number | undefined;
  let lastSequence = 0;
  let expectedSequence = 1;
  /** Per-turn values, including retracted turns, for finish validation. */
  const turnValues = new Map<TurnId, MutableTurnValues>();

  for (const record of records) {
    if (record.sequence !== expectedSequence) {
      throw new SessionLogError(
        ERROR_MESSAGES.eventLog.invalidRecord("sequences must be contiguous"),
      );
    }
    expectedSequence += 1;
    lastSequence = record.sequence;
    const event = record.event;
    accumulateTurnValues(turnValues, event);

    if (event.type === SessionEventType.Header) {
      if (record.sequence !== 1 || header !== undefined) {
        throw new SessionLogError(ERROR_MESSAGES.sessionLog.headerMustBeFirst);
      }
      if (event.sessionId !== sessionId) {
        throw new SessionLogError(
          ERROR_MESSAGES.eventLog.invalidRecord("session id mismatch"),
        );
      }
      header = {
        sessionId: event.sessionId,
        version: event.version,
        timestamp: event.timestamp,
        model: event.model,
        instructions: event.instructions,
        cwd: event.cwd,
        appConfig: event.appConfig,
      };
      metadata = omitUndefined({
        model: event.model,
        instructions: event.instructions,
        cwd: event.cwd,
        appConfig: event.appConfig,
      });
      continue;
    }

    if (event.type === SessionEventType.MetadataChanged) {
      if (metadata === undefined) {
        throw new SessionLogError(ERROR_MESSAGES.sessionLog.missingHeader);
      }
      metadata = applyMetadata(metadata, event);
      continue;
    }

    if (retracted.sequences.has(record.sequence)) continue;
    const turnId = eventTurnId(event);
    if (turnId !== undefined && retracted.turns.has(turnId)) continue;

    switch (event.type) {
      case SessionEventType.Reset:
        messages = [];
        messagesSequence = record.sequence;
        summary = undefined;
        cutoffSequence = undefined;
        activeTurnId = undefined;
        activeTurnSequence = undefined;
        break;

      case SessionEventType.Compaction:
        // The summary replaces projection state through cutoffSequence, but
        // events after the cutoff stay visible. A snapshot committed after the
        // cutoff therefore survives; an older one is discarded.
        summary = event.summary;
        cutoffSequence = event.cutoffSequence;
        if (messagesSequence <= event.cutoffSequence) {
          messages = [];
        }
        if (
          activeTurnSequence !== undefined &&
          activeTurnSequence <= event.cutoffSequence
        ) {
          activeTurnId = undefined;
          activeTurnSequence = undefined;
        }
        break;

      case SessionEventType.TurnStarted:
        activeTurnId = event.turnId;
        activeTurnSequence = record.sequence;
        break;

      case SessionEventType.ModelResponded:
        if (activeTurnId === event.turnId) {
          // Pending state is not projected until TurnFinished supplies the
          // authoritative snapshot, which may be partial for an aborted turn.
        }
        break;

      case SessionEventType.ToolCompleted:
        break;

      case SessionEventType.TurnFinished:
        // Re-validate on replay: the store is a trust boundary, so a manually
        // corrupted finish must not silently replace committed history.
        assertTurnFinishedMatches(
          event,
          deriveTurnValues(turnValues.get(event.turnId)),
        );
        if (event.messages !== undefined) {
          messages = [...event.messages];
          messagesSequence = record.sequence;
        }
        activeTurnId = undefined;
        activeTurnSequence = undefined;
        break;

      default:
        break;
    }
  }

  if (records.length > 0 && header === undefined) {
    throw new SessionLogError(ERROR_MESSAGES.sessionLog.missingHeader);
  }

  return omitUndefined({
    sessionId,
    header,
    metadata,
    summary,
    cutoffSequence,
    messages,
    interruptedTurnId: activeTurnId,
    lastSequence,
  });
}
