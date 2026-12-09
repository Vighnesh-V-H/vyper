import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolExecutionError,
} from "../errors";
import { isMissingFile, isMissingPath } from "../util/fs-errors";
import { isSensitiveRelativePath } from "../util/sensitive-path";
import { assertInsideRoot } from "./path-safety";

export const MAX_TOOL_FILE_BYTES = 2_000_000;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Process-local tails for per-file read-modify-write operations. Tools may run
 * concurrently, so two edits to the same file would otherwise read the same
 * original content and let the last writer silently discard the other change.
 */
const fileOperationTails = new Map<string, Promise<void>>();

function fileLockKey(path: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? path.toLowerCase()
    : path;
}

/**
 * Serialize operations on one canonical file path. The key should be a
 * resolved path so alternate spellings of the same file share a lock.
 */
export async function withFileLock<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = fileLockKey(path);
  const previous = fileOperationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  fileOperationTails.set(key, tail);

  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (fileOperationTails.get(key) === tail) {
      fileOperationTails.delete(key);
    }
  }
}

export interface BoundedTextFile {
  readonly content: string;
  readonly bytesRead: number;
  readonly truncated: boolean;
}

export interface ResolveWritablePathOptions {
  /** Reject the call when the target file does not already exist. */
  readonly mustExist?: boolean;
}

export interface ResolvedWritablePath {
  readonly root: string;
  readonly path: string;
  readonly exists: boolean;
}

/** Resolve a user-supplied relative path and verify its canonical target. */
export async function resolveWorkingPath(
  cwd: string,
  requestedPath: string,
): Promise<{ readonly root: string; readonly path: string }> {
  if (isAbsolute(requestedPath)) {
    throw new ToolExecutionError(
      ERROR_MESSAGES.tools.pathOutsideWorkingDirectory,
    );
  }

  const root = await realpath(cwd);
  const requested = resolve(root, requestedPath);
  assertInsideRoot(root, requested);

  const path = await realpath(requested);
  assertInsideRoot(root, path);
  if (isSensitiveRelativePath(relative(root, path))) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.sensitivePathBlocked);
  }
  return { root, path };
}

/** Remove one canonical regular file below cwd; symbolic links are refused. */
export async function deleteWorkingFile(
  cwd: string,
  requestedPath: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new ToolCancelledError();
  if (isAbsolute(requestedPath)) {
    throw new ToolExecutionError(
      ERROR_MESSAGES.tools.pathOutsideWorkingDirectory,
    );
  }

  const root = await realpath(cwd);
  const requested = resolve(root, requestedPath);
  assertInsideRoot(root, requested);
  const requestedInfo = await lstat(requested);
  if (requestedInfo.isSymbolicLink()) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.deleteSymlinkNotAllowed);
  }

  const path = await realpath(requested);
  assertInsideRoot(root, path);
  if (isSensitiveRelativePath(relative(root, path))) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.sensitivePathBlocked);
  }
  const targetInfo = await lstat(path);
  if (!targetInfo.isFile()) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.deleteRegularFileOnly);
  }
  if (signal.aborted) throw new ToolCancelledError();
  await unlink(path);
}

/**
 * Resolve a path for writing without following a symlink at the target.
 *
 * The parent directory must already exist. Its canonical path is checked
 * against the root, so a symlinked directory cannot redirect the write outside
 * the working tree. Existing files must be regular files; new files are
 * allowed unless `mustExist` is set.
 */
export async function resolveWritablePath(
  cwd: string,
  requestedPath: string,
  options: ResolveWritablePathOptions = {},
): Promise<ResolvedWritablePath> {
  if (isAbsolute(requestedPath)) {
    throw new ToolExecutionError(
      ERROR_MESSAGES.tools.pathOutsideWorkingDirectory,
    );
  }

  const root = await realpath(cwd);
  const requested = resolve(root, requestedPath);
  assertInsideRoot(root, requested);

  let exists = false;
  try {
    const requestedInfo = await lstat(requested);
    exists = true;
    if (requestedInfo.isSymbolicLink()) {
      throw new ToolExecutionError(ERROR_MESSAGES.tools.writeSymlinkNotAllowed);
    }
    if (!requestedInfo.isFile()) {
      throw new ToolExecutionError(ERROR_MESSAGES.tools.writeRegularFileOnly);
    }
  } catch (error) {
    if (!isMissingPath(error)) throw error;
  }

  if (options.mustExist === true && !exists) {
    throw new ToolExecutionError(
      ERROR_MESSAGES.tools.fileNotFound(requestedPath),
    );
  }

  let parent: string;
  try {
    parent = await realpath(dirname(requested));
  } catch (error) {
    if (isMissingPath(error)) {
      throw new ToolExecutionError(ERROR_MESSAGES.tools.parentDirectoryMissing);
    }
    throw error;
  }
  assertInsideRoot(root, parent);
  const parentInfo = await stat(parent);
  if (!parentInfo.isDirectory()) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.parentNotDirectory);
  }

  const path = resolve(parent, basename(requested));
  assertInsideRoot(root, path);
  if (isSensitiveRelativePath(relative(root, path))) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.sensitivePathBlocked);
  }
  return { root, path, exists };
}

/**
 * Write text through a temporary file in the same directory, then rename it
 * into place. The temporary file is created owner-only before content is
 * written, so private targets are never briefly exposed under a weaker mode.
 * The rename keeps readers from observing partial content and preserves the
 * target's existing permission bits.
 */
export async function writeTextFile(
  path: string,
  content: string,
  signal: AbortSignal,
): Promise<number> {
  if (signal.aborted) throw new ToolCancelledError();
  const bytes = Buffer.byteLength(content, "utf8");
  let mode: number | undefined;
  try {
    mode = (await lstat(path)).mode & 0o777;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  // A new file should look like a normal write: 0666 filtered by the umask.
  const intendedMode = mode ?? (0o666 & ~process.umask());

  const directory = dirname(path);
  const temporary = join(directory, `.vyper-write-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    if (signal.aborted) throw new ToolCancelledError();
    if (intendedMode !== 0o600) await chmod(temporary, intendedMode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return bytes;
}

/** Read at most maxBytes, with only one stream chunk of transient overhead. */
export async function readTextFile(
  path: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<BoundedTextFile> {
  const stream = createReadStream(path, {
    highWaterMark: READ_CHUNK_BYTES,
    signal,
  });
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  let truncated = false;

  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBytes - bytesRead;
      if (bytes.byteLength > remaining) {
        if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
        bytesRead = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(bytes);
      bytesRead += bytes.byteLength;
    }
  } finally {
    if (!stream.destroyed) stream.destroy();
  }

  return {
    content: Buffer.concat(chunks, bytesRead).toString("utf8"),
    bytesRead,
    truncated,
  };
}
