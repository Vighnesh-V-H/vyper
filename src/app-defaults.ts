/** Defaults shared by the CLI and TUI composition roots. */
export const DEFAULT_MODEL = "gemini-2.5-flash";
export const DEFAULT_STEPS = 12;
export const PROVIDER_API_KEY_VARIABLE = "GOOGLE_GENERATIVE_AI_API_KEY";

export const DEFAULT_INSTRUCTIONS = [
  "You are a coding assistant working inside the user's repository.",
  "Use the provided tools to inspect files before answering.",
  "Keep answers concise and reference concrete file paths.",
  "Do not run destructive shell commands.",
].join("\n");
