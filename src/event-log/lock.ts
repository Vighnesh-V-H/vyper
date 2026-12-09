import { randomUUID } from "node:crypto";
import { open, readdir, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { ERROR_MESSAGES, EventLogError } from "../errors";
import type { EventLogStreamId } from "../types/ids";
import { hasErrorCode, isMissingFile } from "../util/fs-errors";
import { isRecord } from "../util/is-record";
import { syncDirectory } from "../util/sync-directory";
import { PRIVATE_FILE_MODE } from "./constants";

/** How many times an opener retries after losing the guard election. */
const GUARD_ATTEMPTS = 40;

interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly createdAt: number;
}

interface LockSnapshot {
  readonly exists: boolean;
  readonly owner?: LockOwner;
  readonly mtimeMs?: number;
}

interface GuardSlot {
  readonly path: string;
  readonly token: string;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but cannot be signalled; only ESRCH
    // proves that the owner is gone.
    return !hasErrorCode(error, "ESRCH");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Randomized, capped exponential backoff so losing contenders desynchronize. */
function backoffMs(attempt: number): number {
  return 1 + Math.random() * Math.min(50, 2 ** attempt);
}

function parseLockOwner(value: unknown): LockOwner | undefined {
  if (!isRecord(value)) return undefined;
  const pid = value.pid;
  const host = value.host;
  const token = value.token;
  const createdAt = value.createdAt;
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof host !== "string" ||
    host.length === 0 ||
    typeof token !== "string" ||
    token.length === 0 ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt)
  ) {
    return undefined;
  }
  return { pid, host, token, createdAt };
}

/**
 * Read content and mtime through one file handle so both describe the same
 * inode even if the path is unlinked and recreated while we look at it.
 */
async function readLockSnapshot(path: string): Promise<LockSnapshot> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isMissingFile(error)) return { exists: false };
    throw error;
  }

  try {
    const text = await handle.readFile({ encoding: "utf8" });
    const mtimeMs = (await handle.stat()).mtimeMs;
    let owner: LockOwner | undefined;
    try {
      owner = parseLockOwner(JSON.parse(text));
    } catch {
      owner = undefined;
    }
    return { exists: true, owner, mtimeMs };
  } finally {
    try {
      await handle.close();
    } catch {
      // Nothing useful to do if a read-only handle fails to close.
    }
  }
}

async function lockIsStale(path: string, staleMs: number): Promise<boolean> {
  const snapshot = await readLockSnapshot(path);
  if (!snapshot.exists) return true;
  if (snapshot.owner !== undefined) {
    // A process on another host cannot be checked safely, so treat it as live.
    if (snapshot.owner.host !== hostname()) return false;
    // Known limitation: a reused PID makes a crashed owner's lock look live
    // until that PID exits, and the age fallback below is not consulted for
    // locks with readable metadata. Closing this needs a heartbeat or lease.
    return !isProcessAlive(snapshot.owner.pid);
  }
  // An empty or malformed lock is only abandoned once it has aged out. This
  // covers a crash between creating the lock and writing its owner metadata.
  return (
    snapshot.mtimeMs !== undefined &&
    Date.now() - snapshot.mtimeMs > staleMs
  );
}

/** Guard files owned by this process, so concurrent opens see them as live. */
const activeGuardTokens = new Set<string>();

function guardPrefixFor(lockPath: string): string {
  return `${basename(lockPath)}.guard.`;
}

/**
 * A guard is live while its owner can still be running. Guards are held only
 * for the duration of one acquire attempt, so a guard from another host that
 * has not been touched for `staleMs` is abandoned too.
 */
async function guardIsLive(path: string, staleMs: number): Promise<boolean> {
  const snapshot = await readLockSnapshot(path);
  if (!snapshot.exists) return false;
  const recent =
    snapshot.mtimeMs === undefined ||
    Date.now() - snapshot.mtimeMs <= staleMs;
  if (snapshot.owner !== undefined) {
    if (snapshot.owner.host !== hostname()) return recent;
    if (snapshot.owner.pid === process.pid) {
      return activeGuardTokens.has(snapshot.owner.token);
    }
    return isProcessAlive(snapshot.owner.pid);
  }
  // An empty or malformed guard is live until it has had time to be written.
  return recent;
}

async function releaseGuard(guard: GuardSlot): Promise<void> {
  activeGuardTokens.delete(guard.token);
  try {
    await unlink(guard.path);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}

/**
 * Take the mutual-exclusion guard that serializes every lock creation and
 * every stale-lock removal for one stream.
 *
 * Each contender creates a uniquely named guard file, publishes it, and only
 * then lists the other guard files. It wins only if no other live guard exists.
 * Because every contender creates before it checks, two contenders can never
 * both see "alone": whichever checks second sees the other's file. If both see
 * each other, both back off and retry with jitter, which costs time but never
 * safety. Names are unique and never reused, so removing a dead owner's file
 * cannot delete a guard that another process created later.
 *
 * Invariants a refactor must preserve:
 *  - Create and publish your own guard file BEFORE listing the others. Listing
 *    first reintroduces a window where two contenders both see "alone".
 *  - A loser deletes its own guard file before backing off, so it cannot block
 *    the next round.
 *  - The caller keeps the guard until its create/stale-check/remove sequence
 *    has finished. Releasing early lets another opener interleave with it.
 *  - Never recompute "lowest wins" or reuse guard names; uniqueness is what
 *    makes removing dead guards safe.
 */
async function acquireGuard(
  lockPath: string,
  owner: LockOwner,
  staleMs: number,
): Promise<GuardSlot | undefined> {
  const token = randomUUID();
  const guardOwner: LockOwner = { ...owner, token, createdAt: Date.now() };
  const guard: GuardSlot = { path: `${lockPath}.guard.${token}`, token };
  const ownName = basename(guard.path);
  const prefix = guardPrefixFor(lockPath);
  const directory = dirname(lockPath);

  // Registered before the file exists so a same-process contender that sees
  // the file mid-write never mistakes it for an abandoned guard.
  activeGuardTokens.add(token);
  let handle: FileHandle | undefined;
  try {
    handle = await open(guard.path, "wx", PRIVATE_FILE_MODE);
    await handle.writeFile(JSON.stringify(guardOwner));
    await handle.sync();
    await handle.close();
    handle = undefined;

    for (const name of await readdir(directory)) {
      if (name === ownName || !name.startsWith(prefix)) continue;
      const other = join(directory, name);
      if (await guardIsLive(other, staleMs)) {
        await releaseGuard(guard);
        return undefined;
      }
      // The owner is gone and the name can never be reused, so removing it is
      // safe. Cleanup is best effort.
      try {
        await unlink(other);
      } catch {
        // Another contender may have cleaned it up first.
      }
    }
    return guard;
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The original failure is the useful one.
      }
    }
    try {
      await releaseGuard(guard);
    } catch {
      // Preserve the original election failure.
    }
    throw error;
  }
}

/**
 * Remove an abandoned lock. The caller must hold the guard. Creation and
 * removal share that guard, so a process can never delete a lock another
 * process created after the stale check.
 */
async function removeStaleLock(
  path: string,
  staleMs: number,
): Promise<boolean> {
  if (!(await lockIsStale(path, staleMs))) return false;
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  return true;
}

async function releaseLock(path: string, token: string): Promise<void> {
  const snapshot = await readLockSnapshot(path);
  // Only remove the lock when it is still the one this handle created. A live
  // lock is never removed by recovery, so nothing can replace it between this
  // check and the unlink.
  if (!snapshot.exists || snapshot.owner?.token !== token) return;
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}

/** Create the lock file. The caller must hold the guard. */
async function createLock(
  path: string,
  owner: LockOwner,
): Promise<(() => Promise<void>) | undefined> {
  let handle: FileHandle | undefined;
  let created = false;
  try {
    handle = await open(path, "wx", PRIVATE_FILE_MODE);
    created = true;
    await handle.writeFile(JSON.stringify(owner));
    await handle.sync();
    await handle.close();
    handle = undefined;
    // Make the directory entry durable too; otherwise a crash can leave the
    // lock missing or zero-length after reboot.
    await syncDirectory(dirname(path));
    return async () => releaseLock(path, owner.token);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The original failure is the useful one.
      }
    }
    if (created) {
      try {
        await unlink(path);
      } catch {
        // The lock may already have been removed.
      }
    }
    if (hasErrorCode(error, "EEXIST")) return undefined;
    throw error;
  }
}

/**
 * Take exclusive ownership of a stream before reading it. The lock is a sibling
 * file created with O_EXCL, so a second writer cannot assign sequence numbers
 * from the same snapshot.
 *
 * Every creation attempt, stale check and stale removal runs under the guard
 * (see acquireGuard). Nothing creates the main lock outside the guard, so a
 * recoverer that observes "missing" or "stale" cannot have that observation
 * invalidated by a concurrent creator before it acts on it.
 */
export async function acquireEventLogLock(
  path: string,
  streamId: EventLogStreamId,
  staleMs: number,
): Promise<() => Promise<void>> {
  const owner: LockOwner = {
    pid: process.pid,
    host: hostname(),
    token: randomUUID(),
    createdAt: Date.now(),
  };
  const locked = (): EventLogError =>
    new EventLogError(ERROR_MESSAGES.eventLog.streamLocked(String(streamId)));

  for (let attempt = 0; attempt < GUARD_ATTEMPTS; attempt += 1) {
    const guard = await acquireGuard(path, owner, staleMs);
    if (guard === undefined) {
      // Another opener is inside the critical section or electing at the same
      // time. Back off; the lock state may change before the next attempt.
      await sleep(backoffMs(attempt));
      continue;
    }
    try {
      const created = await createLock(path, owner);
      if (created !== undefined) return created;

      // The lock exists. Remove it only if its owner is gone; a live lock is
      // a genuine "stream is open elsewhere" rejection.
      if (!(await removeStaleLock(path, staleMs))) throw locked();

      // Still under the guard, so no other opener can have created the lock
      // since the removal above.
      const recovered = await createLock(path, owner);
      if (recovered === undefined) throw locked();
      return recovered;
    } finally {
      try {
        await releaseGuard(guard);
      } catch {
        // A leftover guard file is skipped once this process exits. Never mask
        // a successful acquisition or leak the main lock because cleanup
        // failed.
      }
    }
  }
  throw locked();
}
