import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hasErrorCode } from "./fs-errors";

/**
 * fsync a directory so created or removed entries survive a crash. File fsync
 * alone does not make the directory entry durable. Platforms that cannot open
 * or sync directories (Windows) report these codes; anything else, such as
 * EIO, is a real failure and propagates.
 */
export async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (error) {
    if (
      !hasErrorCode(error, "EPERM", "EISDIR", "EINVAL", "ENOTSUP", "EACCES")
    ) {
      throw error;
    }
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Nothing useful to do if a read-only handle fails to close.
      }
    }
  }
}
