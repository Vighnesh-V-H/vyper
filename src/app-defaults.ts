/** Defaults shared by the CLI and TUI composition roots. */
export const DEFAULT_MODEL = "gemini-2.5-flash";
export const DEFAULT_STEPS = 12;
/** Gemini 2.5 Flash input window. Override per deployment with VYPER_CONTEXT_WINDOW. */
export const DEFAULT_CONTEXT_WINDOW = 1_048_576;
export const PROVIDER_API_KEY_VARIABLE = "GOOGLE_GENERATIVE_AI_API_KEY";

export const DEFAULT_INSTRUCTIONS = [
  "You are a coding assistant working inside the user's repository.",
  "Use the provided tools to inspect files before answering.",
  "Keep answers concise and reference concrete file paths.",
  "Use the write and edit tools to modify files, and the delete tool only when the user explicitly requests removal.",
  "Restricted tool calls pause for human approval. Never bypass or retry a declined action.",
].join("\n");
