import { SandboxFailure } from "../errors";
import type { SandboxCommand, SandboxSpec } from "../types/sandbox";
import {
  BLOCKED_ENVIRONMENT_NAME,
  ENVIRONMENT_NAME_PATTERN,
  MAX_COMMAND_BYTES,
  MAX_ENVIRONMENT_BYTES,
  RESERVED_ENVIRONMENT_NAMES,
} from "./constants";
import { backendUnavailable } from "./failure";
import { isWithin, normalizeSandboxPath } from "./paths";

/** Validate a backend request before any command construction or process launch. */
export function validateSpecAndCommand(
  spec: SandboxSpec,
  command: SandboxCommand,
): void {
  if (!spec || typeof spec !== "object" || !command || typeof command !== "object") {
    throw backendUnavailable("Sandbox specification and command are required.");
  }
  if (spec.isolation !== "os") {
    throw backendUnavailable("Only OS isolation is supported by this backend.");
  }
  if (
    !Array.isArray(spec.readOnlyPaths) ||
    !Array.isArray(spec.writablePaths) ||
    !Array.isArray(spec.deniedPaths) ||
    !Array.isArray(spec.environmentAllowlist) ||
    !spec.network ||
    typeof spec.network !== "object" ||
    !spec.limits ||
    typeof spec.limits !== "object"
  ) {
    throw backendUnavailable("Sandbox specification is malformed.");
  }
  for (const name of spec.environmentAllowlist) {
    if (
      typeof name !== "string" ||
      !ENVIRONMENT_NAME_PATTERN.test(name) ||
      BLOCKED_ENVIRONMENT_NAME.test(name)
    ) {
      throw new SandboxFailure(
        "env-violation",
        "Sandbox environment allowlist contains a credential-like or invalid name.",
      );
    }
  }

  const cwd = normalizeSandboxPath(spec.cwd);
  const roots = [...spec.readOnlyPaths, ...spec.writablePaths].map(
    normalizeSandboxPath,
  );
  for (const pathValue of spec.deniedPaths) normalizeSandboxPath(pathValue);
  if (!roots.some((root) => isWithin(root, cwd))) {
    throw backendUnavailable(
      "The working directory must be inside an explicitly mounted path.",
    );
  }
  if (new Set(roots).size !== roots.length) {
    throw backendUnavailable("Duplicate sandbox mount paths are not allowed.");
  }
  for (const writable of spec.writablePaths) {
    const normalizedWritable = normalizeSandboxPath(writable);
    if (
      spec.readOnlyPaths.some(
        (readOnly) => normalizeSandboxPath(readOnly) === normalizedWritable,
      )
    ) {
      throw backendUnavailable("A path cannot be both read-only and writable.");
    }
  }

  if (
    typeof command.executable !== "string" ||
    command.executable.length === 0 ||
    command.executable.includes("\0")
  ) {
    throw backendUnavailable(
      "Sandbox executable must be a non-empty path or command name.",
    );
  }
  if (
    !Array.isArray(command.args) ||
    command.args.some(
      (argument) =>
        typeof argument !== "string" || argument.includes("\0"),
    )
  ) {
    throw backendUnavailable("Sandbox arguments must be NUL-free strings.");
  }
  const commandBytes =
    Buffer.byteLength(command.executable) +
    command.args.reduce(
      (total, argument) => total + Buffer.byteLength(argument) + 1,
      0,
    );
  if (commandBytes > MAX_COMMAND_BYTES) {
    throw backendUnavailable(
      "Sandbox command exceeds the argument-size limit.",
    );
  }
  if (command.stdin !== undefined && typeof command.stdin !== "string") {
    throw backendUnavailable("Sandbox stdin must be a string.");
  }
  if (
    command.environmentOverrides !== undefined &&
    (typeof command.environmentOverrides !== "object" ||
      command.environmentOverrides === null ||
      Array.isArray(command.environmentOverrides))
  ) {
    throw new SandboxFailure(
      "env-violation",
      "Sandbox environment overrides are malformed.",
    );
  }

  const limits = spec.limits;
  for (const [name, limit] of Object.entries(limits)) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      throw backendUnavailable(
        `Sandbox resource limit '${name}' must be a positive safe integer.`,
      );
    }
  }
  const { wallTimeMs, memoryBytes, processCount, outputBytes } = limits;
  if (
    wallTimeMs === undefined ||
    memoryBytes === undefined ||
    processCount === undefined ||
    outputBytes === undefined ||
    wallTimeMs > 365 * 24 * 60 * 60 * 1000
  ) {
    throw backendUnavailable(
      "Wall-time, memory, process, and output limits are required and must be valid.",
    );
  }

  let environmentBytes = 0;
  for (const [name, value] of Object.entries(
    command.environmentOverrides ?? {},
  )) {
    if (
      !ENVIRONMENT_NAME_PATTERN.test(name) ||
      typeof value !== "string" ||
      value.includes("\0")
    ) {
      throw new SandboxFailure(
        "env-violation",
        "Sandbox environment override is malformed.",
      );
    }
    environmentBytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (environmentBytes > MAX_ENVIRONMENT_BYTES) {
      throw new SandboxFailure(
        "env-violation",
        "Sandbox environment overrides exceed the size limit.",
      );
    }
  }
}

/** Return only allowlisted, non-reserved, non-credential overrides, sorted by name. */
export function buildSafeEnvironment(
  spec: SandboxSpec,
  command: SandboxCommand,
): readonly [string, string][] {
  const allowed = new Set(spec.environmentAllowlist);
  const values: [string, string][] = [];
  for (const [name, value] of Object.entries(
    command.environmentOverrides ?? {},
  )) {
    if (BLOCKED_ENVIRONMENT_NAME.test(name)) {
      throw new SandboxFailure(
        "env-violation",
        `Credential-like environment variable '${name}' is blocked.`,
      );
    }
    if (!allowed.has(name) || RESERVED_ENVIRONMENT_NAMES.has(name)) continue;
    values.push([name, value]);
  }
  return values.sort(([left], [right]) => left.localeCompare(right));
}
