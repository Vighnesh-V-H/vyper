import { ConfigurationError, ERROR_MESSAGES } from "../errors";
import type { ToolExecutionEngineOptions } from "../tools/executor";
import type { AgentOptions } from "../types/agent";
import { isNonEmptyString } from "../util/is-non-empty-string";
import { omitUndefined } from "../util/omit-undefined";

export const DEFAULT_MAX_STEPS = 32;

export interface NormalizedAgentOptions {
  readonly maxSteps: number;
  readonly engineOptions: ToolExecutionEngineOptions;
}

/** Validate constructor input once and derive normalized execution settings. */
export function normalizeAgentOptions(
  options: AgentOptions,
): NormalizedAgentOptions {
  if (!options || typeof options !== "object") {
    throw new ConfigurationError(ERROR_MESSAGES.agent.optionsMustBeObject);
  }
  if (!options.model || typeof options.model.generate !== "function") {
    throw new ConfigurationError(ERROR_MESSAGES.agent.modelMustProvideGenerate);
  }
  if (
    !options.context ||
    typeof options.context.prepare !== "function" ||
    typeof options.context.observe !== "function"
  ) {
    throw new ConfigurationError(ERROR_MESSAGES.agent.contextMustProvideHooks);
  }
  if (
    !options.tools ||
    typeof options.tools.get !== "function" ||
    typeof options.tools.list !== "function"
  ) {
    throw new ConfigurationError(ERROR_MESSAGES.agent.toolsMustProvideCatalog);
  }
  if (typeof options.instructions !== "string") {
    throw new ConfigurationError(ERROR_MESSAGES.agent.instructionsMustBeString);
  }
  if (!isNonEmptyString(options.cwd)) {
    throw new ConfigurationError(ERROR_MESSAGES.agent.cwdMustBeNonEmptyString);
  }
  if (options.onEvent !== undefined && typeof options.onEvent !== "function") {
    throw new ConfigurationError(ERROR_MESSAGES.agent.onEventMustBeFunction);
  }
  if (
    options.onEventError !== undefined &&
    typeof options.onEventError !== "function"
  ) {
    throw new ConfigurationError(
      ERROR_MESSAGES.agent.onEventErrorMustBeFunction,
    );
  }
  if (
    options.interceptors !== undefined &&
    (!Array.isArray(options.interceptors) ||
      options.interceptors.some(
        (interceptor) => typeof interceptor !== "function",
      ))
  ) {
    throw new ConfigurationError(
      ERROR_MESSAGES.agent.interceptorsMustBeFunctions,
    );
  }

  if (
    options.approvalProvider !== undefined &&
    (!options.approvalProvider ||
      typeof options.approvalProvider.request !== "function")
  ) {
    throw new ConfigurationError(
      ERROR_MESSAGES.agent.approvalProviderMustProvideRequest,
    );
  }

  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps <= 0) {
    throw new ConfigurationError(
      ERROR_MESSAGES.agent.maxStepsMustBePositiveInteger,
    );
  }

  return {
    maxSteps,
    engineOptions: omitUndefined({
      timeoutMs: options.toolTimeoutMs,
      concurrency: options.toolConcurrency,
      maxResultChars: options.maxToolResultChars,
      approvalProvider: options.approvalProvider,
    }),
  };
}
