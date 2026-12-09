import { createReadStream } from "node:fs";
import { lstat, realpath, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolExecutionError,
} from "../errors";
import { isSensitiveRelativePath } from "../util/sensitive-path";
import { assertInsideRoot } from "./path-safety";

export const MAX_TOOL_FILE_BYTES = 2_000_000;
const READ_CHUNK_BYTES = 64 * 1024;
export interface BoundedTextFile {
  readonly content: string;
  readonly bytesRead: number;
  readonly truncated: boolean;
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
