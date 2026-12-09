import { ERROR_MESSAGES, ToolInputError } from "../errors";
import { isRecord } from "../util/is-record";

/** Treat model-provided tool arguments as an untrusted plain object. */
export function readArguments(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) {
    throw new ToolInputError(ERROR_MESSAGES.tools.argumentsMustBeObject);
  }
  return input;
}

/** Read a required string argument. */
export function requiredString(
  args: Record<string, unknown>,
  key: string,
  message: string,
): string {
  const value = args[key];
  if (typeof value !== "string") throw new ToolInputError(message);
  return value;
}

/** Read a required string that must contain non-whitespace content. */
export function requiredNonBlankString(
  args: Record<string, unknown>,
  key: string,
  message: string,
): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolInputError(message);
  }
  return value;
}

/** Read an optional string argument. */
export function optionalString(
  args: Record<string, unknown>,
  key: string,
  message: string,
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolInputError(message);
  return value;
}

/** Read an optional boolean argument. */
export function optionalBoolean(
  args: Record<string, unknown>,
  key: string,
  message: string,
): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ToolInputError(message);
  return value;
}

/** Maximum supported length for a tool-supplied relative path. */
export const MAX_TOOL_PATH_LENGTH = 500;

/**
 * Read a required relative path and reject values that would be unsafe to
 * pass to path resolution: blank strings, overlong values, and control
 * characters. Containment is enforced separately against the working root.
 */
export function requiredToolPath(
  args: Record<string, unknown>,
  key: string,
  message: string,
): string {
  const path = requiredNonBlankString(args, key, message);
  if (path.length > MAX_TOOL_PATH_LENGTH) {
    throw new ToolInputError(ERROR_MESSAGES.tools.pathTooLong(MAX_TOOL_PATH_LENGTH));
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new ToolInputError(ERROR_MESSAGES.tools.pathContainsControlCharacters);
  }
  return path;
}

/** Read an optional positive integer argument. */
export function optionalPositiveInteger(
  args: Record<string, unknown>,
  key: string,
  message: string,
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolInputError(message);
  }
  return value;
}
