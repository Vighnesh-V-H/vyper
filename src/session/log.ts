import {
  ERROR_MESSAGES,
  ErrorCode,
  EventLogError,
  SessionLogError,
  toError,
} from "../errors";
import type { EventLogRecord } from "../types/event-log";
import { AgentStatus } from "../types/agent";
import { asEventLogStreamId } from "../types/ids";
import type { SessionId, TurnId } from "../types/ids";
import type { JsonObject } from "../types/json-schema";
import type { Message } from "../types/message";
import { SessionEventType } from "../types/session";
import type {
  SessionEvent,
  SessionEventLog,
  SessionEventLogHandle,
  SessionHeaderEvent,
  SessionRetractionEvent,
  SessionSnapshot,
  SessionTurnFinishedEvent,
} from "../types/session";
import { omitUndefined } from "../util/omit-undefined";
import { assertJsonSafeSessionEvent, SessionEventCodec } from "./codec";
import {
  assertTurnFinishedMatches,
  eventTurnId,
  readTurnValues,
  replaySession,
} from "./replay";

export { replaySession } from "./replay";

export interface SessionLogOpenOptions {
  readonly log: SessionEventLog;
  readonly sessionId: SessionId;
  readonly model: string;
  readonly instructions?: string;
  readonly cwd: string;
  readonly appConfig?: JsonObject;
  /** Header schema version. Defaults to the codec version. */
  readonly version?: number;
  /** Injectable clock for deterministic headers and tests. */
  readonly now?: () => number;
  /** Injectable codec for adapters that share a different schema version. */
  readonly codec?: SessionEventCodec;
}

/**
 * Final status of a recorded turn. Every finished turn commits the conversation
 * it reached: completed and max-steps turns commit their full snapshot, while
 * aborted turns commit the partial snapshot recorded before cancellation.
 */
export type FinishTurnInput =
  | {
      readonly status: AgentStatus.Completed | AgentStatus.MaxSteps;
      readonly messages: readonly Message[];
    }
  | {
      readonly status: AgentStatus.Aborted;
      readonly messages: readonly Message[];
    };

/**
 * A validated, resumable session log.
 *
 * `open()` writes a header at sequence 1 and flushes it before returning.
 * TurnFinished records are checked against already-appended ModelResponded and
 * ToolCompleted events; a mismatch poisons the handle instead of leaving a
 * corrupt history that later replay would trust.
 */
export class SessionLog {
  readonly sessionId: SessionId;
  readonly #handle: SessionEventLogHandle;
  readonly #codec: SessionEventCodec;
  readonly #events: SessionEvent[] = [];
  #poisoned: Error | undefined;
  #closed = false;
  #queue: Promise<void> = Promise.resolve();

  private constructor(
    sessionId: SessionId,
    handle: SessionEventLogHandle,
    codec: SessionEventCodec,
    events: readonly SessionEvent[],
  ) {
    this.sessionId = sessionId;
    this.#handle = handle;
    this.#codec = codec;
    events.forEach((event, index) => {
      this.#events[index] = event;
    });
  }

  static async open(options: SessionLogOpenOptions): Promise<SessionLog> {
    if (
      typeof options.model !== "string" ||
      options.model.length === 0 ||
      typeof options.cwd !== "string" ||
      options.cwd.length === 0
    ) {
      throw new SessionLogError(
        "Session model and cwd must be non-empty strings",
      );
    }
    const codec = options.codec ?? new SessionEventCodec();
    const expectedVersion = options.version ?? codec.version;
    if (!Number.isInteger(expectedVersion) || expectedVersion <= 0) {
      throw new SessionLogError(
        ERROR_MESSAGES.eventLog.invalidRecord(
          "session version must be a positive integer",
        ),
      );
    }

    const streamId = asEventLogStreamId(options.sessionId);
    const handle = await options.log.open(streamId);

    try {
      const events: SessionEvent[] = [];
      for await (const record of handle.read()) {
        if (record.streamId !== streamId) {
          throw new SessionLogError(
            ERROR_MESSAGES.eventLog.invalidRecord("stream id mismatch"),
          );
        }
        if (record.version !== codec.version) {
          throw new SessionLogError(
            ERROR_MESSAGES.eventLog.invalidRecord(
              `unsupported version ${record.version}`,
            ),
          );
        }
        if (record.sequence !== events.length + 1) {
          throw new SessionLogError(
            ERROR_MESSAGES.eventLog.invalidRecord(
              "sequences must be contiguous",
            ),
          );
        }
        const event = codec.decode(record.event);
        if (event.type === SessionEventType.Header && events.length > 0) {
          throw new SessionLogError(
            ERROR_MESSAGES.sessionLog.headerMustBeFirst,
          );
        }
        events.push(event);
      }

      if (events.length === 0) {
        const header: SessionHeaderEvent = omitUndefined({
          type: SessionEventType.Header,
          sessionId: options.sessionId,
          version: expectedVersion,
          timestamp: (options.now ?? Date.now)(),
          model: options.model,
          instructions: options.instructions,
          cwd: options.cwd,
          appConfig: options.appConfig,
        });
        assertJsonSafeSessionEvent(header);
        await handle.append(header);
        await handle.flush();
        return new SessionLog(options.sessionId, handle, codec, [header]);
      }

      const first = events[0];
      if (first?.type !== SessionEventType.Header) {
        throw new SessionLogError(ERROR_MESSAGES.sessionLog.missingHeader);
      }
      if (first.sessionId !== options.sessionId) {
        throw new SessionLogError(
          ERROR_MESSAGES.eventLog.invalidRecord("session id mismatch"),
        );
      }
      if (first.version !== expectedVersion) {
        throw new SessionLogError(
          ERROR_MESSAGES.eventLog.invalidRecord(
            `unsupported session version ${first.version}`,
          ),
        );
      }
      return new SessionLog(options.sessionId, handle, codec, events);
    } catch (error) {
      // Never leak an opened stream when validation or header creation fails.
      try {
        await handle.close();
      } catch {
        // The original failure is the useful one.
      }
      throw error;
    }
  }

  get nextSequence(): number {
    return this.#handle.nextSequence;
  }

  append(event: SessionEvent): Promise<EventLogRecord<SessionEvent>> {
    return this.#enqueue(() => this.#append(event));
  }

  /**
   * Derive a finished turn's `output`, `steps`, and `usage` from the
   * ModelResponded events already recorded, then append the result atomically.
   * Callers cannot submit fields that disagree with the log.
   */
  finishTurn(
    turnId: TurnId,
    input: FinishTurnInput,
  ): Promise<EventLogRecord<SessionEvent>> {
    return this.#enqueue(async () => {
      this.#assertWritable();
      if (!this.#events.some((item) => eventTurnId(item) === turnId)) {
        throw new SessionLogError(
          ERROR_MESSAGES.eventLog.invalidRecord(
            `turn ${turnId} has no recorded events`,
          ),
        );
      }

      const derived = readTurnValues(this.#events, turnId);
      const base = {
        type: SessionEventType.TurnFinished as const,
        turnId,
        output: derived.output,
        steps: derived.steps,
        usage: derived.usage,
      };
      const event: SessionTurnFinishedEvent =
        input.status === AgentStatus.Aborted
          ? {
              ...base,
              status: AgentStatus.Aborted,
              messages: [...input.messages],
            }
          : { ...base, status: input.status, messages: [...input.messages] };
      return this.#append(event);
    });
  }

  /**
   * Retract the whole turn by targeting its first recorded event. Storage keeps
   * every record; replay excludes the turn from projection.
   */
  retractTurn(
    turnId: TurnId,
    reason: string,
  ): Promise<EventLogRecord<SessionEvent>> {
    return this.#enqueue(async () => {
      this.#assertWritable();
      const index = this.#events.findIndex(
        (item) => eventTurnId(item) === turnId,
      );
      if (index < 0) {
        throw new SessionLogError(
          ERROR_MESSAGES.eventLog.invalidRecord(
            `turn ${turnId} has no recorded events`,
          ),
        );
      }
      return this.#append({
        type: SessionEventType.Retraction,
        retractsSequence: index + 1,
        reason,
      });
    });
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #append(event: SessionEvent): Promise<EventLogRecord<SessionEvent>> {
    this.#assertWritable();

    try {
      // Decode through the codec so an event that could not be read back after
      // a restart is rejected before it reaches storage.
      const validated = this.#codec.decode(event);
      assertJsonSafeSessionEvent(validated);
      this.#validate(validated);

      const record = await this.#handle.append(validated);
      this.#events[record.sequence - 1] = validated;
      return record;
    } catch (error) {
      this.#poisoned = toError(error);
      throw error;
    }
  }

  #validate(event: SessionEvent): void {
    if (event.type === SessionEventType.Header) {
      throw new SessionLogError(ERROR_MESSAGES.sessionLog.headerImmutable);
    }

    if (event.type === SessionEventType.MetadataChanged) {
      if (
        event.model === undefined &&
        event.instructions === undefined &&
        event.cwd === undefined &&
        event.appConfig === undefined
      ) {
        throw new SessionLogError(ERROR_MESSAGES.sessionLog.metadataMustChange);
      }
      return;
    }

    if (event.type === SessionEventType.TurnFinished) {
      if (!this.#events.some((item) => eventTurnId(item) === event.turnId)) {
        throw new SessionLogError(
          ERROR_MESSAGES.eventLog.invalidRecord(
            `turn ${event.turnId} has no recorded events`,
          ),
        );
      }
      if (
        this.#events.some(
          (item) =>
            item?.type === SessionEventType.TurnFinished &&
            item.turnId === event.turnId,
        )
      ) {
        throw new SessionLogError(
          ERROR_MESSAGES.sessionLog.turnAlreadyFinished(event.turnId),
        );
      }
      assertTurnFinishedMatches(
        event,
        readTurnValues(this.#events, event.turnId),
      );
      return;
    }

    if (event.type === SessionEventType.Compaction) {
      const sequence = this.#handle.nextSequence;
      if (
        event.cutoffSequence < 0 ||
        event.cutoffSequence >= sequence ||
        event.cutoffSequence > this.#events.length
      ) {
        throw new SessionLogError(
          ERROR_MESSAGES.sessionLog.compactionCutoffInvalid(
            event.cutoffSequence,
            sequence,
          ),
        );
      }
      return;
    }

    if (event.type === SessionEventType.Retraction) {
      this.#validateRetraction(event);
    }
  }

  #validateRetraction(event: SessionRetractionEvent): void {
    const target = this.#events[event.retractsSequence - 1];
    if (target === undefined) {
      throw new SessionLogError(
        ERROR_MESSAGES.sessionLog.retractionTargetMissing(
          event.retractsSequence,
        ),
      );
    }
    if (eventTurnId(target) === undefined) {
      throw new SessionLogError(
        ERROR_MESSAGES.sessionLog.retractionTargetInvalid(
          event.retractsSequence,
        ),
      );
    }
    for (const item of this.#events) {
      if (
        item?.type === SessionEventType.Retraction &&
        item.retractsSequence === event.retractsSequence
      ) {
        throw new SessionLogError(
          ERROR_MESSAGES.sessionLog.retractionTargetAlreadyRetracted(
            event.retractsSequence,
          ),
        );
      }
    }
  }

  async flush(): Promise<void> {
    this.#assertWritable();
    try {
      await this.#handle.flush();
    } catch (error) {
      this.#poisoned = toError(error);
      throw error;
    }
  }

  /** Bounded snapshot of durable records, matching the event-log contract. */
  read(): AsyncIterable<EventLogRecord<SessionEvent>> {
    return this.#handle.read();
  }

  /** Replay the records durable at call time. */
  async snapshot(): Promise<SessionSnapshot> {
    const records: EventLogRecord<SessionEvent>[] = [];
    for await (const record of this.read()) records.push(record);
    return replaySession(this.sessionId, records);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#handle.close();
    } catch {
      // close() is idempotent and safe after write failures.
    }
  }

  #assertWritable(): void {
    if (this.#poisoned !== undefined) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.poisoned(this.#poisoned.message),
        ErrorCode.EventLogPoisoned,
        { cause: this.#poisoned },
      );
    }
    if (this.#closed) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.invalidRecord("session log is closed"),
      );
    }
  }
}
