
import { main } from "./cli";
import { errorMessage } from "./errors";

export * from "./errors";
export * from "./types";

export { Agent } from "./agent/agent";
export { AnthropicModel } from "./providers/anthropic";
export type { AnthropicModelOptions } from "./providers/anthropic";
export { GeminiModel } from "./providers/gemini";
export type { GeminiModelOptions } from "./providers/gemini";
export { OpenAIModel } from "./providers/openai";
export type { OpenAIModelOptions } from "./providers/openai";
export {
  createProviderModel,
  defaultContextWindow,
  resolveProviderConfiguration,
} from "./providers/config";
export type { ProviderConfiguration, ProviderName } from "./providers/config";
export { AgentEventChannels } from "./agent/events";
export type {
  AgentEventChannelOptions,
  AgentEventDispatchExtras,
} from "./agent/events";
export { validateModelResponse } from "./agent/model-response";

export { CompactingContext } from "./context/compacting";
export type { CompactingContextOptions } from "./context/compacting";
export { FullHistoryContext } from "./context/full-history";
export { ModelSummarizer } from "./context/model-summarizer";
export type { ModelSummarizerOptions } from "./context/model-summarizer";
export { CharTokenMeter } from "./context/token-meter";

export { FileEventLog } from "./event-log/file";
export type { FileEventLogOptions } from "./event-log/file";
export { MemoryEventLog } from "./event-log/memory";
export type { MemoryEventLogOptions } from "./event-log/memory";

export {
  assertJsonSafeSessionEvent,
  persistedModelResponse,
  readJsonObject,
  readJsonValue,
  SessionEventCodec,
} from "./session/codec";
export { ChatSession } from "./session/chat";
export type {
  ChatSessionOpenOptions,
  ChatSessionOptions,
} from "./session/chat";
export { replaySession, SessionLog } from "./session/log";
export type { FinishTurnInput, SessionLogOpenOptions } from "./session/log";
export { SessionRecorder } from "./session/recorder";
export type { SessionRecorderOptions } from "./session/recorder";

export {
  SandboxExecutor,
  buildBubblewrapArguments,
  createOSSandboxBroker,
  hashGrantIntegrity,
  LinuxSandboxBroker,
} from "./sandbox";
export type { BubblewrapArgumentsOptions, OSCommandSandboxBrokerOptions } from "./sandbox";
export * from "./schema/sandbox";

export { ToolRegistry } from "./tools/registry";
export { ToolExecutionEngine, executeTool } from "./tools/executor";
export type {
  ExecuteToolOptions,
  ToolExecutionCallbacks,
  ToolExecutionEngineOptions,
  ToolExecutionRequest,
} from "./tools/executor";
export { builtinTools, createToolRegistry, discoverTools } from "./tools/discovery";
export type { ToolDiscoveryOptions } from "./tools/discovery";
export {
  isJsonSchema,
  validateToolDefinition,
  TOOL_NAME_PATTERN,
} from "./tools/validation";
export { defineTool } from "./tools/define-tool";
export type { DefinedTool, DefineToolOptions } from "./tools/define-tool";
export { defineSandboxedCommandTool } from "./tools/sandboxed-command";
export type {
  DefineSandboxedCommandToolOptions,
  SandboxCommandPlan,
} from "./tools/sandboxed-command";
export { read } from "./tools/builtin/read";
export { write } from "./tools/builtin/write";
export { edit } from "./tools/builtin/edit";
export { deleteFile } from "./tools/builtin/delete";
export { grep } from "./tools/builtin/grep";
export { bash, createBashTool, parseCommandArguments } from "./tools/builtin/bash";
export type { BashSandboxOptions } from "./tools/builtin/bash";

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
