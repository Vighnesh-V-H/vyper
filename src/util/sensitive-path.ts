const SENSITIVE_NAMES = new Set([
  ".aws",
  ".azure",
  ".config",
  ".docker",
  ".git",
  ".git-credentials",
  ".gitconfig",
  ".gnupg",
  ".kube",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".ssh",
  ".env",
  ".envrc",
  "credentials.json",
  "id_ed25519",
  "id_rsa",
  "service-account.json",
]);

const SENSITIVE_NAME_PATTERN = /(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|private[-_]?key)(?:[._-]|$)/;
const SENSITIVE_FILE_EXTENSION = /\.(?:pem|p12|pfx|key)$/;
const SOURCE_FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|pyi|go|rs|java|kt|kts|scala|sc|c|h|cc|hh|cpp|hpp|cs|swift|rb|php|ex|exs|erl|hrl|hs|lhs|lua|pl|pm|r|m|mm|sql|vue|svelte|astro|sh|bash|zsh)$/;

/** Match a sensitive path segment, not an arbitrary ancestor of a project. */
export function isSensitiveName(value: string): boolean {
  const name = value.toLowerCase();
  return SENSITIVE_NAMES.has(name) ||
    name.startsWith(".env.") ||
    SENSITIVE_FILE_EXTENSION.test(name) ||
    (!SOURCE_FILE_EXTENSION.test(name) && SENSITIVE_NAME_PATTERN.test(name));
}

/** Check only a path relative to the trusted project root. */
export function isSensitiveRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").toLowerCase();
  return normalized.split("/").filter(Boolean).some(isSensitiveName);
}
