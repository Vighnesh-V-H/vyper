import { opendir } from "node:fs/promises";
import { join as hostJoin } from "node:path";
import { SandboxFailure } from "../errors";
import { isSensitiveName } from "../util/sensitive-path";
import {
  MAX_CREDENTIAL_SCAN_DEPTH,
  MAX_CREDENTIAL_SCAN_ENTRIES,
} from "./constants";
import { backendUnavailable } from "./failure";

/** Find credential-like paths beneath an allowed directory, failing closed. */
export async function discoverSensitivePaths(root: string): Promise<string[]> {
  const sensitivePaths: string[] = [];
  let scannedEntries = 0;
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_CREDENTIAL_SCAN_DEPTH) {
      throw backendUnavailable(
        "Credential path scan exceeded its maximum directory depth.",
      );
    }
    const handle = await opendir(directory).catch((error: unknown) => {
      throw backendUnavailable(
        "Unable to inspect an allowed directory for credential files.",
        error,
      );
    });
    try {
      for await (const entry of handle) {
        scannedEntries += 1;
        if (scannedEntries > MAX_CREDENTIAL_SCAN_ENTRIES) {
          throw backendUnavailable(
            "Credential path scan exceeded its entry limit.",
          );
        }
        const entryPath = hostJoin(directory, entry.name);
        if (isSensitiveName(entry.name)) {
          sensitivePaths.push(entryPath);
        } else if (entry.isDirectory()) {
          await visit(entryPath, depth + 1);
        }
      }
    } catch (error) {
      if (error instanceof SandboxFailure) throw error;
      throw backendUnavailable(
        "Unable to inspect an allowed directory for credential files.",
        error,
      );
    }
  };
  await visit(root, 0);
  return sensitivePaths;
}
