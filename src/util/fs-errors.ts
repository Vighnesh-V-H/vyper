/** Read a string-valued `code` property from an unknown thrown value. */
function errorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) {
    return undefined;
  }
  return typeof value.code === "string" ? value.code : undefined;
}

/** True when a thrown value carries one of the given filesystem error codes. */
export function hasErrorCode(value: unknown, ...codes: string[]): boolean {
  const code = errorCode(value);
  return code !== undefined && codes.includes(code);
}

/** ENOENT: the requested path (or one of its components) does not exist. */
export function isMissingFile(value: unknown): boolean {
  return hasErrorCode(value, "ENOENT");
}

/** ENOENT/ENOTDIR: the path is absent or a parent component is not a directory. */
export function isMissingPath(value: unknown): boolean {
  return hasErrorCode(value, "ENOENT", "ENOTDIR");
}
