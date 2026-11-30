import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { ERROR_MESSAGES, ToolExecutionError } from "../errors";
import { assertInsideRoot } from "./path-safety";

export const MAX_TOOL_FILE_BYTES = 2_000_000;
const READ_CHUNK_BYTES = 64 * 1024;
const SENSITIVE_DIRECTORIES = new Set([
  ".aws",
  ".azure",
  ".config",
  ".docker",
  ".git",
  ".gnupg",
  ".kube",
  ".ssh",
]);
const SENSITIVE_FILES = new Set([
  ".git-credentials",
  ".gitconfig",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "credentials.json",
  "id_ed25519",
  "id_rsa",
  "service-account.json",
]);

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
  if (isSensitivePath(path)) {
    throw new ToolExecutionError(ERROR_MESSAGES.tools.sensitivePathBlocked);
  }
  return { root, path };
}

/** Protect common credential stores for all in-process filesystem tools. */
export function isSensitivePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  return segments.some((segment) =>
    SENSITIVE_DIRECTORIES.has(segment) ||
    segment === ".env" ||
    segment.startsWith(".env.") ||
    segment === ".envrc" ||
    SENSITIVE_FILES.has(segment) ||
    /(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|private[-_]?key)(?:[._-]|$)/.test(segment) ||
    /\.(?:pem|p12|pfx|key)$/.test(segment)
  );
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
