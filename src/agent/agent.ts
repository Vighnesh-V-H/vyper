import {
  AgentError,
  ConfigurationError,
  ConversationError,
  ERROR_MESSAGES,
  toError,
} from "../errors";
import { AgentErrorStage, AgentEventType, AgentStatus } from "../types/agent";
import type {
  AgentEvent,
  AgentEventHandler,
  AgentEventInterceptor,
  AgentOptions,
  AgentResult,
  AgentRunOptions,
} from "../types/agent";
import type { ContextManager, TokenUsage } from "../types/context";
import type { ToolCallId } from "../types/ids";
import type { Message, ToolCall, UserMessage } from "../types/message";
import type { Model, ModelRequest, ModelResponse } from "../types/model";
import type {
  ToolApprovalOutcome,
  ToolApprovalRequest,
  ToolCatalog,
  ToolExecutionResult,
} from "../types/tools";
import { ToolExecutionErrorKind } from "../types/tools";
import { ToolExecutionEngine } from "../tools/executor";
import type { ToolExecutionEngineOptions } from "../tools/executor";
import { omitUndefined } from "../util/omit-undefined";
import {
  appendUserMessage,
  normalizeConversation,
  validateConversation,
} from "./conversation";
import {
  cloneResponseForEvent,
  cloneToolResultForEvent,
  responseText,
  syntheticToolResult,
} from "./event-payloads";
import { AgentEventChannels } from "./events";
import { collectModelStream } from "./model-stream";
import type { ModelStreamResult } from "./model-stream";
import { readResponseUsage, validateModelResponse } from "./model-response";
import { normalizeAgentOptions } from "./options";
import { buildRequestMessages, validatePreparedContext } from "./step";
import type { PreparedStep } from "./step";
import { snapshotTools } from "./tool-snapshot";
import type { ToolSnapshot } from "./tool-snapshot";

/**
 * A provider-neutral agent loop.
 *
 * The loop owns turn sequencing and conversation invariants, not tool or
 * context policy. It only knows the Model, ToolCatalog, and ContextManager
 * contracts. Each run is stateless: pass the conversation in and use the
 * returned messages for the next run.
 *
 * Invariants:
 * - An assistant message containing tool calls is always followed by exactly
 *   one tool message per call, in call order.
 * - Malformed model output is rejected before it mutates history.
 * - Tool failures are fed back to the model as tool results, not thrown.
 * - Tools are snapshotted at run start, so mid-run catalog changes affect only
 *   the next run.
 */
export class Agent {
  readonly model: Model;
  readonly instructions: string;
  readonly tools: ToolCatalog;
  readonly context: ContextManager;
  readonly cwd: string;
  readonly maxSteps: number;
  readonly engineOptions: ToolExecutionEngineOptions;
  /** Convenience view of the constructor observer, kept for compatibility. */
  readonly onEvent: AgentEventHandler | undefined;
  readonly #events: AgentEventChannels;

  constructor(options: AgentOptions) {
    const { maxSteps, engineOptions } = normalizeAgentOptions(options);

    this.model = options.model;
    this.instructions = options.instructions;
    this.tools = options.tools;
    this.context = options.context;
    this.cwd = options.cwd;
    this.maxSteps = maxSteps;
    this.onEvent = options.onEvent;
    this.engineOptions = engineOptions;
    this.#events = new AgentEventChannels(
      options.onEventError === undefined
        ? {}
        : { onError: options.onEventError },
    );
    if (options.onEvent !== undefined) this.#events.subscribe(options.onEvent);
    for (const interceptor of options.interceptors ?? []) {
      this.#events.intercept(interceptor);
    }

    // Fail fast on invalid execution options; runs build an engine from a
    // catalog snapshot instead of this throwaway instance.
    new ToolExecutionEngine(options.tools, engineOptions);
  }

  /** Register a read-only observer. The returned function unsubscribes. */
  subscribe(handler: AgentEventHandler): () => void {
    return this.#events.subscribe(handler);
  }

  /** Register an interceptor. The returned function unsubscribes. */
  intercept(interceptor: AgentEventInterceptor): () => void {
    return this.#events.intercept(interceptor);
  }

  /**
   * Run until the model stops requesting tools, a limit is hit, or the run is
   * cancelled. A string input is appended as a user message; an array is used
   * as the existing conversation.
   *
   * Instructions are injected as the system message for each model call. The
   * conversation should therefore contain user, assistant, and tool messages,
   * not a system prompt of its own. Adjacent user messages are merged, and the
   * history is validated before any provider call.
   *
   * Each step:
   * 1. prepare and validate context,
   * 2. call the model (tool-free on the final step),
   * 3. validate the response and record usage,
   * 4. execute tool calls and append their results,
   * 5. repeat until the model answers, a limit is reached, or the run aborts.
   */
  async run(
    input: string | readonly Message[],
    options: AgentRunOptions = {},
  ): Promise<AgentResult> {
    if (typeof input !== "string" && !Array.isArray(input)) {
      throw new ConfigurationError(
        ERROR_MESSAGES.agent.inputMustBeStringOrMessages,
      );
    }
    if (!options || typeof options !== "object") {
      throw new ConfigurationError(ERROR_MESSAGES.agent.runOptionsMustBeObject);
    }
    if (
      options.onEvent !== undefined &&
      typeof options.onEvent !== "function"
    ) {
      throw new ConfigurationError(
        ERROR_MESSAGES.agent.runOnEventMustBeFunction,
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

    let history: Message[];
    let usedToolCallIds: Set<ToolCallId>;
    if (typeof input === "string") {
      history = [{ role: "user", content: input }];
      usedToolCallIds = new Set();
    } else {
      history = normalizeConversation(input);
      usedToolCallIds = validateConversation(history);
    }

    const signal = options.signal ?? new AbortController().signal;
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let steps = 0;
    const runObservers =
      options.onEvent === undefined ? undefined : [options.onEvent];

    const emit = (event: AgentEvent): Promise<void> =>
      this.#events.emit(event, {
        observers: runObservers,
        interceptors: options.interceptors,
      });
    const finish = async (result: AgentResult): Promise<AgentResult> => {
      await emit({
        type: AgentEventType.Stop,
        status: result.status,
        steps: result.steps,
      });
      return result;
    };
    const resultBase = (output: string) => ({
      messages: history,
      output,
      steps,
      usage,
    });
    const completed = (output: string): Promise<AgentResult> =>
      finish({ status: AgentStatus.Completed, ...resultBase(output) });
    const maxStepsReached = (output: string): Promise<AgentResult> =>
      finish({ status: AgentStatus.MaxSteps, ...resultBase(output) });
    const fail = async (
      stage: AgentErrorStage,
      error: Error,
      errorStep = steps,
    ): Promise<AgentResult> => {
      await emit({ type: AgentEventType.Error, step: errorStep, stage, error });
      return finish({
        status: AgentStatus.Error,
        stage,
        error,
        ...resultBase(error.message),
      });
    };
    const aborted = (): Promise<AgentResult> =>
      finish({
        status: AgentStatus.Aborted,
        ...resultBase(ERROR_MESSAGES.agent.runAborted),
      });
    const appendSyntheticToolResults = async (
      step: number,
      calls: readonly ToolCall[],
      content: string,
      errorKind:
        ToolExecutionErrorKind.Cancelled | ToolExecutionErrorKind.Execution,
    ): Promise<void> => {
      for (const call of calls) {
        const result = syntheticToolResult(
          call.id,
          call.name,
          content,
          errorKind,
        );
        history.push({
          role: "tool",
          toolCallId: call.id,
          content: result.content,
        });
        await emit({
          type: AgentEventType.ToolResult,
          step,
          result: cloneToolResultForEvent(result),
        });
      }
    };
    /**
     * Capture whatever a cancelled model call produced. A response that
     * arrived just before cancellation is still recorded; tool calls get
     * synthetic cancelled results so the partial conversation stays valid for
     * the next run.
     */
    const commitAbortedResponse = async (
      step: number,
      rawResponse: unknown,
      alreadyRecorded = false,
    ): Promise<AgentResult> => {
      let response: ModelResponse;
      try {
        response = validateModelResponse(rawResponse);
      } catch {
        const text = responseText(rawResponse);
        if (text === undefined || text.trim().length === 0) return aborted();
        response = { text, toolCalls: [] };
      }

      const toolCalls = response.toolCalls.filter(
        (call) => !usedToolCallIds.has(call.id),
      );
      const text = response.text ?? "";
      if (toolCalls.length === 0 && text.trim().length === 0) {
        return aborted();
      }

      const committed: ModelResponse = omitUndefined({
        text: text.length > 0 ? text : undefined,
        toolCalls,
        usage: response.usage,
      });

      if (!alreadyRecorded && committed.usage !== undefined) {
        try {
          this.context.observe(committed.usage, [...history]);
        } catch (error) {
          await emit({
            type: AgentEventType.Warning,
            step,
            stage: AgentErrorStage.Context,
            error: toError(error),
          });
        }
      }

      if (!alreadyRecorded) {
        await emit({
          type: AgentEventType.ModelResponse,
          step,
          response: cloneResponseForEvent(committed),
          partial: true,
        });
      }
      history.push({
        role: "assistant",
        ...(text.length > 0 ? { content: text } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
      for (const call of toolCalls) usedToolCallIds.add(call.id);
      if (toolCalls.length > 0) {
        await appendSyntheticToolResults(
          step,
          toolCalls,
          ERROR_MESSAGES.tools.executionCancelled,
          ToolExecutionErrorKind.Cancelled,
        );
      }
      return aborted();
    };

    if (signal.aborted) return aborted();

    let snapshot: ToolSnapshot;
    let engine: ToolExecutionEngine;
    try {
      snapshot = snapshotTools(this.tools);
      engine = new ToolExecutionEngine(snapshot.catalog, this.engineOptions);
    } catch (error) {
      return fail(AgentErrorStage.Configuration, toError(error));
    }
    const modelTools = snapshot.modelTools;

    while (steps < this.maxSteps) {
      if (signal.aborted) return aborted();

      const step = steps + 1;
      const finalStep = step === this.maxSteps;
      await emit({ type: AgentEventType.StepStart, step });

      let stepContext: PreparedStep;
      try {
        stepContext = validatePreparedContext(
          await this.context.prepare({
            messages: [...history],
            system: this.instructions,
            signal,
          }),
          this.instructions,
        );
      } catch (error) {
        if (signal.aborted) return aborted();
        return fail(AgentErrorStage.Context, toError(error), step);
      }

      history = stepContext.messages;
      usedToolCallIds = stepContext.toolCallIds;
      await emit({
        type: AgentEventType.ContextPrepared,
        step,
        compacted: stepContext.compacted,
        tokensEstimated: stepContext.tokensEstimated,
      });

      if (signal.aborted) return aborted();

      const requestMessages = buildRequestMessages(
        history,
        stepContext.system,
        finalStep,
      );

      steps = step;
      const request: ModelRequest = {
        messages: requestMessages,
        tools: finalStep ? [] : modelTools,
        signal,
      };
      let rawResponse: ModelResponse;
      if (typeof this.model.streamText === "function") {
        let streamed: ModelStreamResult;
        try {
          streamed = await collectModelStream(
            this.model.streamText(request),
            signal,
          );
        } catch (error) {
          if (signal.aborted) return aborted();
          return fail(AgentErrorStage.Model, toError(error));
        }

        const streamedUsage = readResponseUsage(streamed.response);
        if (streamedUsage) {
          usage.inputTokens += streamedUsage.inputTokens;
          usage.outputTokens += streamedUsage.outputTokens;
        }
        if (streamed.aborted) {
          return commitAbortedResponse(step, streamed.response);
        }
        rawResponse = streamed.response;
      } else {
        try {
          rawResponse = await this.model.generate(request);
        } catch (error) {
          if (signal.aborted) return aborted();
          return fail(AgentErrorStage.Model, toError(error));
        }

        const billedUsage = readResponseUsage(rawResponse);
        if (billedUsage) {
          usage.inputTokens += billedUsage.inputTokens;
          usage.outputTokens += billedUsage.outputTokens;
        }
      }

      // A provider response that arrived before cancellation still belongs in
      // the partial transcript. Only a call that never produced a response is
      // discarded.
      if (signal.aborted) {
        return commitAbortedResponse(step, rawResponse);
      }

      let response: ModelResponse;
      try {
        response = validateModelResponse(rawResponse);
      } catch (error) {
        return fail(AgentErrorStage.Response, toError(error));
      }

      for (const call of response.toolCalls) {
        if (usedToolCallIds.has(call.id)) {
          return fail(
            AgentErrorStage.Response,
            new ConversationError(
              ERROR_MESSAGES.conversation.duplicateToolCallId(call.id),
            ),
          );
        }
      }

      if (response.usage) {
        try {
          this.context.observe(response.usage, [...history]);
        } catch (error) {
          await emit({
            type: AgentEventType.Warning,
            step,
            stage: AgentErrorStage.Context,
            error: toError(error),
          });
        }
      }

      // Cloning keeps event handlers from mutating conversation state.
      await emit({
        type: AgentEventType.ModelResponse,
        step,
        response: cloneResponseForEvent(response),
      });
      if (signal.aborted) {
        // The normal ModelResponse event was already emitted (and recorded by
        // any interceptors) before this check, so only commit the transcript.
        return commitAbortedResponse(step, response, true);
      }

      const text = response.text ?? "";
      if (response.toolCalls.length === 0) {
        history.push({
          role: "assistant",
          ...(text.length > 0 ? { content: text } : {}),
        });
        if (finalStep) {
          return maxStepsReached(text);
        }
        return completed(text);
      }

      if (finalStep) {
        await emit({
          type: AgentEventType.Warning,
          step,
          stage: AgentErrorStage.Response,
          error: new AgentError(ERROR_MESSAGES.agent.finalStepRequestedTools),
        });
        return maxStepsReached(
          text.trim().length > 0
            ? text
            : ERROR_MESSAGES.agent.maxStepsReached(this.maxSteps),
        );
      }

      for (const call of response.toolCalls) usedToolCallIds.add(call.id);
      history.push({
        role: "assistant",
        ...(text.length > 0 ? { content: text } : {}),
        toolCalls: response.toolCalls,
      });

      const deferred: UserMessage[] = [];
      let concluded = false;
      let results: ToolExecutionResult[];
      try {
        const requests = response.toolCalls.map((call) => ({
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
        }));
        results = await engine.executeMany(
          requests,
          {
            cwd: this.cwd,
            signal,
            deferContext: (message) => {
              if (
                !message ||
                message.role !== "user" ||
                typeof message.content !== "string"
              ) {
                throw new AgentError(
                  ERROR_MESSAGES.agent.deferContextRequiresUserMessage,
                );
              }
              deferred.push({ role: "user", content: message.content });
            },
            concludeTurn: () => {
              concluded = true;
            },
          },
          {
            onStart: (request) =>
              emit({
                type: AgentEventType.ToolStart,
                step,
                callId: request.callId,
                name: request.name,
              }),
            onApprovalRequested: (approval: ToolApprovalRequest) =>
              emit({
                type: AgentEventType.ToolApprovalRequested,
                step,
                approval,
              }),
            onApprovalResolved: (
              approval: ToolApprovalRequest,
              outcome: ToolApprovalOutcome,
            ) =>
              emit({
                type: AgentEventType.ToolApprovalResolved,
                step,
                approval,
                outcome,
              }),
            onResult: (result) =>
              emit({
                type: AgentEventType.ToolResult,
                step,
                result: cloneToolResultForEvent(result),
              }),
          },
        );
      } catch (error) {
        const failure = toError(error);
        if (signal.aborted) {
          await appendSyntheticToolResults(
            step,
            response.toolCalls,
            ERROR_MESSAGES.tools.executionCancelled,
            ToolExecutionErrorKind.Cancelled,
          );
          return aborted();
        }

        await appendSyntheticToolResults(
          step,
          response.toolCalls,
          ERROR_MESSAGES.agent.toolExecutionFailed(failure.message),
          ToolExecutionErrorKind.Execution,
        );
        return fail(AgentErrorStage.Tools, failure);
      }

      // validateModelResponse guarantees unique call ids, so this map cannot
      // collapse two different calls.
      const resultsById = new Map<ToolCallId, ToolExecutionResult>();
      for (const result of results) resultsById.set(result.callId, result);
      for (const call of response.toolCalls) {
        let result = resultsById.get(call.id);
        if (!result) {
          result = syntheticToolResult(
            call.id,
            call.name,
            ERROR_MESSAGES.agent.missingToolResult,
            ToolExecutionErrorKind.Execution,
          );
          await emit({
            type: AgentEventType.ToolResult,
            step,
            result: cloneToolResultForEvent(result),
          });
        }
        history.push({
          role: "tool",
          toolCallId: call.id,
          content: result.content,
        });
      }
      for (const message of deferred)
        appendUserMessage(history, message.content);

      if (signal.aborted) return aborted();
      if (concluded) return completed(text);
    }

    return maxStepsReached(ERROR_MESSAGES.agent.maxStepsReached(this.maxSteps));
  }
}
