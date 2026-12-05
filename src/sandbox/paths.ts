import { posix as path } from "node:path";
import { backendUnavailable } from "./failure";

/** Validate and normalize an absolute, canonical POSIX sandbox path. */
export function normalizeSandboxPath(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !path.isAbsolute(value)
  ) {
    throw backendUnavailable("Sandbox paths must be absolute, canonical POSIX paths.");
  }
  const normalized = path.normalize(value);
  if (normalized !== value || normalized === "/") {
    throw backendUnavailable(
      "Sandbox paths must be canonical and cannot refer to the host root.",
    );
  }
  return normalized;
}

/** True when `candidate` is the same path as, or beneath, `parent`. */
export function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** Number of path segments, used to process parents before children. */
export function mountDepth(value: string): number {
  return value.split("/").filter(Boolean).length;
}
