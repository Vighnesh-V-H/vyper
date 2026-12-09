import { SandboxFailure } from "../errors";

/** Construct the standard fail-closed error for an unavailable sandbox backend. */
export function backendUnavailable(
  message: string,
  cause?: unknown,
): SandboxFailure {
  return new SandboxFailure(
    "backend-unavailable",
    message,
    cause === undefined ? undefined : { cause },
  );
}
