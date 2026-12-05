import { mkdir, open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  ERROR_MESSAGES,
  ErrorCode,
  EventLogError,
  errorMessage,
  toError,
} from "../errors";
import type {
  EventLog,
  EventLogCodec,
  EventLogHandle,
  EventLogRecord,
} from "../types/event-log";
import type { EventLogStreamId } from "../types/ids";
import { isMissingFile } from "../util/fs-errors";
import { isRecord } from "../util/is-record";
import { syncDirectory } from "../util/sync-directory";
import {
  DEFAULT_STALE_LOCK_MS,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from "./constants";
import { acquireEventLogLock } from "./lock";

export interface FileEventLogOptions<TEvent> {
  /** Directory holding one JSONL file per stream. Created when missing. */
  readonly directory: string;
  /** Decodes untrusted event payloads when a stream is opened. */
  readonly codec: EventLogCodec<TEvent>;
  /** Envelope version written and accepted. Defaults to the codec version. */
  readonly version?: number;
  /**
   * Age in ms after which a lock or guard with no checkable owner (malformed,
   * or owned by another host) is treated as abandoned. Defaults to 60s.
   */
  readonly staleLockMs?: number;
}

function invalid(detail: string): never {
  throw new EventLogError(ERROR_MESSAGES.eventLog.invalidRecord(detail));
}

interface ParsedRecords<TEvent> {
  readonly records: EventLogRecord<TEvent>[];
  /** Byte length of the valid prefix that may be retained on disk. */
  readonly validBytes: number;
  /** True when a valid final record was accepted without its newline. */
  readonly needsNewline: boolean;
}

/**
 * A stream id must never escape the configured directory. Encoding keeps the
 * file name readable for normal ids while turning separators into `%2F`/`%5C`.
 * The encoded name can never contain a path separator, so containment holds by
 * construction. It does not defend against a symlink planted inside the log
 * directory; that needs filesystem permissions, not name handling.
 */
function fileNameFor(streamId: EventLogStreamId): string {
  return `${encodeURIComponent(streamId)}.jsonl`;
}

function readEnvelope<TEvent>(
  value: unknown,
  streamId: EventLogStreamId,
  version: number,
  codec: EventLogCodec<TEvent>,
  line: number,
): EventLogRecord<TEvent> {
  if (!isRecord(value)) invalid(`line ${line} must be an object`);
  if (typeof value.version !== "number" || value.version !== version) {
    invalid(`line ${line} has unsupported version ${String(value.version)}`);
  }
  if (value.streamId !== streamId) {
    invalid(`line ${line} belongs to another stream`);
  }
  if (
    typeof value.sequence !== "number" ||
    !Number.isInteger(value.sequence) ||
    value.sequence <= 0
  ) {
    invalid(`line ${line} has an invalid sequence`);
  }
  if (
    typeof value.timestamp !== "number" ||
    !Number.isFinite(value.timestamp)
  ) {
    invalid(`line ${line} has an invalid timestamp`);
  }
  if (!("event" in value)) invalid(`line ${line} is missing an event`);
  const sequence = value.sequence;
  const id = value.id === undefined
    ? `${streamId}:${sequence}`
    : typeof value.id === "string" && value.id.length > 0
      ? value.id
      : invalid(`line ${line} has an invalid id`);
  const parentId = value.parentId === undefined
    ? sequence === 1
      ? null
      : `${streamId}:${sequence - 1}`
    : value.parentId === null || typeof value.parentId === "string"
      ? value.parentId
      : invalid(`line ${line} has an invalid parentId`);
  return {
    id,
    parentId,
    version,
    streamId,
    sequence: value.sequence,
    timestamp: value.timestamp,
    event: codec.decode(value.event),
  };
}

function parseCompleteRecords<TEvent>(
  text: string,
  streamId: EventLogStreamId,
  version: number,
  codec: EventLogCodec<TEvent>,
  firstSequence: number,
): EventLogRecord<TEvent>[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  // A trailing newline terminates the last record; it is not an empty record.
  if (lines.at(-1) === "") lines.pop();

  const records: EventLogRecord<TEvent>[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const lineNumber = index + 1;
    if (line.trim().length === 0) {
      invalid(`line ${lineNumber} is empty`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      invalid(`line ${lineNumber} is not valid JSON: ${errorMessage(error)}`);
    }
    const record = readEnvelope(parsed, streamId, version, codec, lineNumber);
    const expected = firstSequence + records.length;
    if (record.sequence !== expected) {
      invalid(
        `line ${lineNumber} has sequence ${record.sequence}; expected ${expected}`,
      );
    }
    assertParentLink(records, record, lineNumber);
    records.push(record);
  }
  return records;
}

function assertParentLink<TEvent>(
  precedingRecords: readonly EventLogRecord<TEvent>[],
  record: EventLogRecord<TEvent>,
  lineNumber: number,
): void {
  const expectedParent = precedingRecords.at(-1)?.id ?? null;
  if (record.parentId !== expectedParent) {
    invalid(`line ${lineNumber} does not link to its preceding entry`);
  }
}

function parseRecords<TEvent>(
  data: Buffer,
  streamId: EventLogStreamId,
  version: number,
  codec: EventLogCodec<TEvent>,
): ParsedRecords<TEvent> {
  if (data.length === 0) {
    return { records: [], validBytes: 0, needsNewline: false };
  }

  // A complete record is newline-terminated. Anything after the final newline
  // is an interrupted append and must not be treated as committed history.
  if (data[data.length - 1] === 0x0a) {
    const records = parseCompleteRecords(
      data.toString("utf8"),
      streamId,
      version,
      codec,
      1,
    );
    return { records, validBytes: data.length, needsNewline: false };
  }

  const lastNewline = data.lastIndexOf(0x0a);
  const completeBytes = lastNewline < 0 ? 0 : lastNewline + 1;
  const records = parseCompleteRecords(
    data.subarray(0, completeBytes).toString("utf8"),
    streamId,
    version,
    codec,
    1,
  );

  const tail = data.subarray(completeBytes).toString("utf8");
  const line = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
  if (line.trim().length === 0) {
    return { records, validBytes: completeBytes, needsNewline: false };
  }

  // A fully written record can lose only its trailing newline. Keep it when it
  // validates. A JSON syntax error means the tail is an interrupted write and
  // may be discarded, but a complete JSON value that fails envelope or payload
  // validation is incompatible history and must be reported, not truncated.
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { records, validBytes: completeBytes, needsNewline: false };
  }
  const lineNumber = records.length + 1;
  const record = readEnvelope(parsed, streamId, version, codec, lineNumber);
  if (record.sequence !== lineNumber) {
    invalid(
      `line ${lineNumber} has sequence ${record.sequence}; expected ${lineNumber}`,
    );
  }
  assertParentLink(records, record, lineNumber);
  records.push(record);
  return { records, validBytes: data.length, needsNewline: true };
}

/**
 * Write the whole buffer, looping on short writes. The handle is opened in
 * append mode and no `position` is passed, so the kernel places every write at
 * the end of the file. `offset` here is an offset INTO THE BUFFER, not the
 * file. Do not pass a file position: it would be ignored or break framing.
 */
async function writeAll(file: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await file.write(
      buffer,
      offset,
      buffer.length - offset,
    );
    if (bytesWritten <= 0) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.invalidRecord("write made no progress"),
      );
    }
    offset += bytesWritten;
  }
}

/**
 * Append-only JSONL event log with one file per stream.
 *
 * `open()` takes exclusive ownership of the stream's lock file before reading,
 * so two writers cannot derive conflicting sequence numbers from the same
 * snapshot. A second open rejects until the owning handle closes.
 *
 * Every append is serialized through a queue so sequence order and file order
 * agree. `flush()` is the durability barrier: it waits for queued writes and
 * syncs the file. `read()` returns an in-memory snapshot of the durable prefix:
 * records covered by a successful `flush()` (or loaded from disk at open).
 * Appended records become readable after the next `flush()`.
 */
export class FileEventLog<TEvent> implements EventLog<TEvent> {
  readonly #directory: string;
  readonly #codec: EventLogCodec<TEvent>;
  readonly #version: number;
  readonly #staleLockMs: number;

  constructor(options: FileEventLogOptions<TEvent>) {
    if (
      typeof options.directory !== "string" ||
      options.directory.length === 0
    ) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.invalidRecord(
          "directory must be a non-empty string",
        ),
      );
    }
    const version = options.version ?? options.codec.version;
    if (!Number.isInteger(version) || version <= 0) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.invalidRecord(
          "version must be a positive integer",
        ),
      );
    }
    const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    if (!Number.isFinite(staleLockMs) || staleLockMs <= 0) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.invalidRecord(
          "staleLockMs must be a positive number",
        ),
      );
    }
    this.#directory = options.directory;
    this.#codec = options.codec;
    this.#version = version;
    this.#staleLockMs = staleLockMs;
  }

  async open(streamId: EventLogStreamId): Promise<EventLogHandle<TEvent>> {
    if (streamId.length === 0) {
      invalid("stream id must be non-empty");
    }
    const madeDirectory = await mkdir(this.#directory, {
      recursive: true,
      mode: PRIVATE_DIR_MODE,
    });
    if (madeDirectory !== undefined) {
      // recursive mkdir returns the FIRST directory it created. Every directory
      // from there down to the log directory is new, and each one's entry lives
      // in its parent, so sync the whole chain plus the first one's parent.
      // Syncing only the endpoints would leave intermediate entries (for
      // example `.vyper` inside the repo, or `sessions` inside `.vyper`)
      // volatile.
      const first = resolve(madeDirectory);
      let current = resolve(this.#directory);
      const chain: string[] = [];
      for (;;) {
        chain.push(current);
        if (current === first) break;
        const parent = dirname(current);
        if (parent === current) break; // reached the root; first not on path
        current = parent;
      }
      await syncDirectory(dirname(first));
      for (const directory of chain.reverse()) await syncDirectory(directory);
    }
    const path = join(this.#directory, fileNameFor(streamId));
    const releaseLock = await acquireEventLogLock(
      `${path}.lock`,
      streamId,
      this.#staleLockMs,
    );

    let file: FileHandle | undefined;
    try {
      let data: Buffer;
      let isNewFile = false;
      try {
        data = await readFile(path);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        data = Buffer.alloc(0);
        isNewFile = true;
      }

      const parsed = parseRecords(data, streamId, this.#version, this.#codec);
      // Drop an interrupted tail before appending, otherwise the next record
      // would be concatenated onto the partial line. Windows rejects truncate
      // on an append-mode handle, so do it through a separate read/write handle.
      if (parsed.validBytes < data.length) {
        const truncating = await open(path, "r+");
        try {
          await truncating.truncate(parsed.validBytes);
          // Truncation is an inode change, so fsync the file (not the
          // directory) to make the discarded tail stay discarded.
          await truncating.sync();
        } finally {
          await truncating.close();
        }
      }
      const opened = await open(path, "a", PRIVATE_FILE_MODE);
      file = opened;
      // A newly created log file is only durable once its directory entry is.
      if (isNewFile) await syncDirectory(this.#directory);
      if (parsed.needsNewline) {
        await writeAll(opened, Buffer.from("\n"));
      }
      return new FileEventLogHandle(
        streamId,
        opened,
        parsed.records,
        this.#version,
        this.#codec,
        releaseLock,
      );
    } catch (error) {
      if (file !== undefined) {
        try {
          await file.close();
        } catch {
          // The original failure is the useful one.
        }
      }
      try {
        await releaseLock();
      } catch {
        // Releasing a lock must not mask the open failure.
      }
      throw error;
    }
  }
}

class FileEventLogHandle<TEvent> implements EventLogHandle<TEvent> {
  readonly streamId: EventLogStreamId;
  readonly #file: FileHandle;
  readonly #records: EventLogRecord<TEvent>[];
  readonly #version: number;
  readonly #codec: EventLogCodec<TEvent>;
  readonly #releaseLock: () => Promise<void>;
  #nextSequence: number;
  /** Last entry ID accepted for writing, including queued appends. */
  #lastAcceptedId: string | null;
  /** Length of the prefix of #records covered by a successful fsync. */
  #durableCount: number;
  #queue: Promise<void> = Promise.resolve();
  #poisoned: Error | undefined;
  #closePromise: Promise<void> | undefined;
  #closing = false;
  #fileClosed = false;
  #closed = false;

  constructor(
    streamId: EventLogStreamId,
    file: FileHandle,
    records: EventLogRecord<TEvent>[],
    version: number,
    codec: EventLogCodec<TEvent>,
    releaseLock: () => Promise<void>,
  ) {
    this.streamId = streamId;
    this.#file = file;
    this.#records = records;
    this.#version = version;
    this.#codec = codec;
    this.#releaseLock = releaseLock;
    this.#nextSequence = records.length + 1;
    this.#lastAcceptedId = records.at(-1)?.id ?? null;
    // Records parsed at open came from the file, so they are already on disk.
    this.#durableCount = records.length;
  }

  get nextSequence(): number {
    return this.#nextSequence;
  }

  async append(event: TEvent): Promise<EventLogRecord<TEvent>> {
    this.#assertAccepting();
    // Validate before assigning a sequence so a rejected event cannot leave a
    // gap in the stream. The codec also returns the persisted, JSON-safe view.
    const validated = this.#codec.decode(event);
    const sequence = this.#nextSequence;
    const id = `${this.streamId}:${sequence}`;
    const record: EventLogRecord<TEvent> = {
      id,
      parentId: this.#lastAcceptedId,
      version: this.#version,
      streamId: this.streamId,
      sequence,
      timestamp: Date.now(),
      event: validated,
    };
    this.#nextSequence += 1;
    this.#lastAcceptedId = id;

    const operation = this.#queue.then(() => this.#write(record));
    this.#queue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
    return record;
  }

  async flush(): Promise<void> {
    this.#assertAccepting();
    await this.#queue;
    this.#assertAccepting();
    // Every record counted here was fully written before this synchronous
    // read, so the sync below covers all of them. Records appended after this
    // point are not covered and stay hidden from read() until a later flush.
    const covered = this.#records.length;
    try {
      await this.#file.sync();
    } catch (error) {
      this.#poison(toError(error));
      throw error;
    }
    this.#durableCount = Math.max(this.#durableCount, covered);
  }

  /**
   * Returns only records covered by a successful sync (records loaded at open
   * are already on disk). Appended-but-unflushed records are excluded, so a
   * caller can never treat history as saved that a crash could still lose.
   * Call `flush()` first to read your own latest appends.
   */
  read(): AsyncIterable<EventLogRecord<TEvent>> {
    // Capture the snapshot at call time; later appends stay invisible.
    const snapshot = this.#records.slice(0, this.#durableCount);
    return (async function* (): AsyncGenerator<EventLogRecord<TEvent>> {
      for (const record of snapshot) yield record;
    })();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    if (this.#closePromise !== undefined) return this.#closePromise;
    const operation = this.#close();
    this.#closePromise = operation;
    try {
      await operation;
    } finally {
      this.#closePromise = undefined;
    }
  }

  async #close(): Promise<void> {
    this.#closing = true;
    try {
      await this.#queue;
    } catch {
      // Writes already report and poison the handle; close still releases it.
    }
    if (!this.#fileClosed) {
      try {
        if (this.#poisoned === undefined) {
          const covered = this.#records.length;
          await this.#file.sync();
          this.#durableCount = Math.max(this.#durableCount, covered);
        }
      } catch {
        // Closing must remain safe after write or sync failures.
      }
      try {
        await this.#file.close();
      } catch {
        // Already closed or otherwise unusable; nothing else to release.
      }
      this.#fileClosed = true;
    }
    // Surface unlock failures and leave #closed unset so a later close() can
    // retry. Otherwise the lock would stay live for as long as this process.
    await this.#releaseLock();
    this.#closed = true;
  }

  async #write(record: EventLogRecord<TEvent>): Promise<void> {
    this.#assertOpen();
    try {
      // The codec already validated and cloned the event. Write the complete
      // line, looping on short writes so framing is never silently truncated.
      await writeAll(
        this.#file,
        Buffer.from(`${JSON.stringify(record)}\n`, "utf8"),
      );
      this.#records.push(record);
    } catch (error) {
      this.#poison(toError(error));
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#poisoned !== undefined) {
      throw new EventLogError(
        ERROR_MESSAGES.eventLog.poisoned(this.#poisoned.message),
        ErrorCode.EventLogPoisoned,
        { cause: this.#poisoned },
      );
    }
    if (this.#closed) {
      invalid("handle is closed");
    }
  }

  #assertAccepting(): void {
    this.#assertOpen();
    if (this.#closing) {
      invalid("handle is closing");
    }
  }

  #poison(error: Error): void {
    if (this.#poisoned === undefined) this.#poisoned = error;
  }
}
