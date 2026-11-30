import {
  ConfigurationError,
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolTimeoutError,
  errorMessage,
} from "../errors";
import { ToolExecutionErrorKind } from "../types/tools";
import type {
  ToolApprovalOutcome,
  ToolApprovalProvider,
  ToolApprovalPrompt,
  ToolApprovalRequest,
  ToolCatalog,
  ToolContext,
  ToolExecutionRequest,
  ToolExecutionResult,
} from "../types/tools";
import { omitUndefined } from "../util/omit-undefined";

export type { ToolExecutionRequest };

export interface ExecuteToolOptions extends ToolContext, ToolExecutionRequest {
  /** Human gate for calls whose tool definition marks them restricted. */
  readonly approvalProvider?: ToolApprovalProvider;
  /** One-shot override for the engine-level timeout. */
  readonly timeoutMs?: number;
  /** One-shot override for the rendered-output cap. */
  readonly maxResultChars?: number;
}

export interface ToolExecutionEngineOptions {
  /** Per-call timeout. Undefined means no engine-level timeout. */
  readonly timeoutMs?: number;
  /** Cap for rendered tool output. Defaults to 100k characters. */
  readonly maxResultChars?: number;
  /** Maximum concurrent calls in executeMany(). Defaults to 1 (sequential). */
  readonly concurrency?: number;
  /** Human gate for calls whose tool definition marks them restricted. */
  readonly approvalProvider?: ToolApprovalProvider;
}

export interface ToolExecutionCallbacks {
  /** Called when a call enters the executor, including cancelled/unknown calls. */
  readonly onStart?: (request: ToolExecutionRequest) => void | Promise<void>;
  /** Called immediately before asking a human to approve a restricted call. */
  readonly onApprovalRequested?: (approval: ToolApprovalRequest) => void | Promise<void>;
  /** Called after a human decision is received. */
  readonly onApprovalResolved?: (
    approval: ToolApprovalRequest,
    outcome: ToolApprovalOutcome,
  ) => void | Promise<void>;
  /** Called as each result settles, in completion order. */
  readonly onResult?: (result: ToolExecutionResult) => void | Promise<void>;
}

async function notify<T>(
  callback: ((value: T) => void | Promise<void>) | undefined,
  value: T,
): Promise<void> {
  if (!callback) return;
  try {
    await callback(value);
  } catch {
    // Observability callbacks must not affect execution.
  }
}

async function notifyApprovalResolved(
  callback: ToolExecutionCallbacks["onApprovalResolved"],
  approval: ToolApprovalRequest,
  outcome: ToolApprovalOutcome,
): Promise<void> {
  if (!callback) return;
  try {
    await callback(approval, outcome);
  } catch {
    // Observability callbacks must not affect execution.
  }
}

const DEFAULT_MAX_RESULT_CHARS = 100_000;
const DEFAULT_CONCURRENCY = 1;

/** Bound text to exactly maxChars when truncation is needed. */
function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n... [truncated ${text.length - maxChars} characters]`;
  if (marker.length >= maxChars) return marker.slice(0, maxChars);
  return `${text.slice(0, maxChars - marker.length)}${marker}`;
}

function normalizePositiveNumber(
  value: number | undefined,
  message: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value <= 0) {
    throw new ConfigurationError(message);
  }
  return value;
}

function normalizePositiveInteger(
  value: number | undefined,
  fallback: number,
  message: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigurationError(message);
  }
  return value;
}

function validApprovalPrompt(value: unknown): value is ToolApprovalPrompt {
  return (
    typeof value === "object" &&
    value !== null &&
    "display" in value &&
    typeof value.display === "string" &&
    value.display.trim().length > 0 &&
    value.display.length <= 3_200 &&
    "reason" in value &&
    typeof value.reason === "string" &&
    value.reason.trim().length > 0 &&
    value.reason.length <= 1_000
  );
}

function validApprovalOutcome(value: unknown): value is ToolApprovalOutcome {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return false;
  }
  if (value.kind === "approved") return true;
  return (
    value.kind === "declined" &&
    (!("reason" in value) || value.reason === undefined || typeof value.reason === "string")
  );
}

function waitForSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    operation.catch(() => {});
    return Promise.reject(new ToolCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(new ToolCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        signal.aborted ? reject(new ToolCancelledError()) : resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Executes tool calls with explicit cancellation, timeout, result bounding,
 * and error classification.
 *
 * Tool-level failures never throw: they become isError results that the model
 * can read and react to. Cancellation is cooperative — the engine stops
 * waiting even if a tool ignores its signal, but it cannot undo side effects.
 */
export class ToolExecutionEngine {
  readonly #catalog: ToolCatalog;
  readonly #timeoutMs: number | undefined;
  readonly #maxResultChars: number;
  readonly #concurrency: number;
  readonly #approvalProvider: ToolApprovalProvider | undefined;

  constructor(catalog: ToolCatalog, options: ToolExecutionEngineOptions = {}) {
    if (!catalog || typeof catalog.get !== "function" || typeof catalog.list !== "function") {
      throw new ConfigurationError(
        ERROR_MESSAGES.executor.catalogMustProvideGetAndList,
      );
    }
    this.#catalog = catalog;
    this.#timeoutMs = normalizePositiveNumber(
      options.timeoutMs,
      ERROR_MESSAGES.executor.timeoutMustBePositiveNumber,
    );
    this.#maxResultChars = normalizePositiveInteger(
      options.maxResultChars,
      DEFAULT_MAX_RESULT_CHARS,
      ERROR_MESSAGES.executor.maxResultCharsMustBePositiveInteger,
    );
    this.#concurrency = normalizePositiveInteger(
      options.concurrency,
      DEFAULT_CONCURRENCY,
      ERROR_MESSAGES.executor.concurrencyMustBePositiveInteger,
    );
    if (
      options.approvalProvider !== undefined &&
      (!options.approvalProvider || typeof options.approvalProvider.request !== "function")
    ) {
      throw new ConfigurationError("approvalProvider must provide request()");
    }
    this.#approvalProvider = options.approvalProvider;
  }

  async execute(
    request: ToolExecutionRequest,
    context: ToolContext,
    callbacks?: ToolExecutionCallbacks,
  ): Promise<ToolExecutionResult> {

    await notify(callbacks?.onStart, request);

    const startedAt = Date.now();

    const complete = async (
      result: ToolExecutionResult,
    ): Promise<ToolExecutionResult> => {
      await notify(callbacks?.onResult, result);
      return result;
    };

    const fail = (
      kind: ToolExecutionErrorKind,
      content: string,
    ): Promise<ToolExecutionResult> =>
      complete({
        callId: request.callId,
        name: request.name,
        content: boundText(content, this.#maxResultChars),
        isError: true,
        errorKind: kind,
        durationMs: Date.now() - startedAt,
      });

    const cancelled = (): Promise<ToolExecutionResult> =>
      fail(
        ToolExecutionErrorKind.Cancelled,
        ERROR_MESSAGES.tools.executionCancelled,
      );

    if (context.signal.aborted) return cancelled();

    const tool = this.#catalog.get(request.name);
    if (!tool) {
      return fail(
        ToolExecutionErrorKind.UnknownTool,
        ERROR_MESSAGES.executor.unknownTool(request.name),
      );
    }

    let args: unknown;
    try {
      args = tool.parse(request.arguments);
    } catch (error) {
      return fail(
        ToolExecutionErrorKind.InvalidArguments,
        ERROR_MESSAGES.executor.invalidArguments(
          request.name,
          errorMessage(error),
        ),
      );
    }

    if (context.signal.aborted) return cancelled();

    const timeoutSignal =
      this.#timeoutMs === undefined
        ? undefined
        : AbortSignal.timeout(this.#timeoutMs);
    const signal = timeoutSignal
      ? AbortSignal.any([context.signal, timeoutSignal])
      : context.signal;
    const timedOut = (): boolean =>
      timeoutSignal?.aborted === true && !context.signal.aborted;
    const toolContext: ToolContext = omitUndefined({
      cwd: context.cwd,
      signal,
      deferContext: context.deferContext,
      concludeTurn: context.concludeTurn,
    });

    let approvalPrompt: ToolApprovalPrompt | undefined;
    try {
      approvalPrompt = tool.approval?.(args);
    } catch (error) {
      return fail(
        ToolExecutionErrorKind.Execution,
        ERROR_MESSAGES.executor.approvalPromptFailed(request.name, errorMessage(error)),
      );
    }
    if (approvalPrompt !== undefined) {
      if (!validApprovalPrompt(approvalPrompt)) {
        return fail(
          ToolExecutionErrorKind.Execution,
          ERROR_MESSAGES.executor.invalidApprovalPrompt(request.name),
        );
      }
      if (this.#approvalProvider === undefined) {
        return fail(
          ToolExecutionErrorKind.ApprovalRequired,
          ERROR_MESSAGES.executor.approvalProviderRequired(request.name),
        );
      }
      const approval: ToolApprovalRequest = {
        callId: request.callId,
        toolName: request.name,
        display: approvalPrompt.display,
        reason: approvalPrompt.reason,
      };
      await notify(callbacks?.onApprovalRequested, { ...approval });
      let outcome: unknown;
      try {
        outcome = await waitForSignal(
          this.#approvalProvider.request({ ...approval }, { signal }),
          signal,
        );
      } catch (error) {
        const decline: ToolApprovalOutcome = {
          kind: "declined",
          reason: timedOut()
            ? ERROR_MESSAGES.executor.timedOut(this.#timeoutMs)
            : context.signal.aborted
              ? ERROR_MESSAGES.tools.executionCancelled
              : ERROR_MESSAGES.executor.approvalFailed(errorMessage(error)),
        };
        await notifyApprovalResolved(
          callbacks?.onApprovalResolved,
          { ...approval },
          decline,
        );
        if (timedOut()) {
          return fail(
            ToolExecutionErrorKind.Timeout,
            ERROR_MESSAGES.executor.timedOut(this.#timeoutMs),
          );
        }
        if (context.signal.aborted) return cancelled();
        return fail(
          ToolExecutionErrorKind.Execution,
          ERROR_MESSAGES.executor.approvalFailed(errorMessage(error)),
        );
      }
      if (!validApprovalOutcome(outcome)) {
          await notifyApprovalResolved(callbacks?.onApprovalResolved, { ...approval }, {
          kind: "declined",
          reason: ERROR_MESSAGES.executor.invalidApprovalOutcome,
        });
        return fail(
          ToolExecutionErrorKind.Execution,
          ERROR_MESSAGES.executor.invalidApprovalOutcome,
        );
      }
      const decision: ToolApprovalOutcome = outcome.kind === "approved"
        ? { kind: "approved" }
        : {
            kind: "declined",
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
          };
      await notifyApprovalResolved(
        callbacks?.onApprovalResolved,
        { ...approval },
        { ...decision },
      );
      if (decision.kind === "declined") {
        return fail(
          ToolExecutionErrorKind.ApprovalDeclined,
          ERROR_MESSAGES.executor.approvalDeclined(decision.reason),
        );
      }
    }

    if (signal.aborted) {
      if (timedOut()) {
        return fail(
          ToolExecutionErrorKind.Timeout,
          ERROR_MESSAGES.executor.timedOut(this.#timeoutMs),
        );
      }
      return cancelled();
    }

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      const abort = (): void => {
        reject(
          timedOut()
            ? new ToolTimeoutError(this.#timeoutMs)
            : new ToolCancelledError(),
        );
      };
      if (signal.aborted) {
        abort();
        return;
      }
      onAbort = abort;
      signal.addEventListener("abort", abort, { once: true });
    });

    let result: unknown;
    try {
      result = await Promise.race([
        Promise.resolve(tool.execute(args, toolContext)),
        aborted,
      ]);
    } catch (error) {
      if (timedOut()) {
        return fail(
          ToolExecutionErrorKind.Timeout,
          ERROR_MESSAGES.executor.timedOut(this.#timeoutMs),
        );
      }
      if (context.signal.aborted) return cancelled();
      return fail(
        ToolExecutionErrorKind.Execution,
        ERROR_MESSAGES.executor.failed(request.name, errorMessage(error)),
      );
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }

    if (context.signal.aborted) return cancelled();
    if (timedOut()) {
      return fail(
        ToolExecutionErrorKind.Timeout,
        ERROR_MESSAGES.executor.timedOut(this.#timeoutMs),
      );
    }

    let rendered: unknown;
    try {
      rendered = tool.render(args, result);
    } catch (error) {
      return fail(
        ToolExecutionErrorKind.Execution,
        ERROR_MESSAGES.executor.renderFailed(
          request.name,
          errorMessage(error),
        ),
      );
    }
    if (typeof rendered !== "string") {
      return fail(
        ToolExecutionErrorKind.Execution,
        ERROR_MESSAGES.executor.renderMustReturnString(request.name),
      );
    }

    return complete({
      callId: request.callId,
      name: request.name,
      content: boundText(rendered, this.#maxResultChars),
      isError: false,
      durationMs: Date.now() - startedAt,
    });
  }

  /**
   * Execute a batch while preserving input order in the returned array.
   * Concurrency is bounded by the engine setting; the default is sequential.
   */
  async executeMany(
    requests: readonly ToolExecutionRequest[],
    context: ToolContext,
    callbacks?: ToolExecutionCallbacks,
  ): Promise<ToolExecutionResult[]> {
    if (requests.length === 0) return [];
    const results = new Array<ToolExecutionResult>(requests.length);
    const workerCount = Math.min(this.#concurrency, requests.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= requests.length) return;
        const request = requests[index];
        if (!request) return;
        results[index] = await this.execute(request, context, callbacks);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }
}

/** One-shot convenience wrapper for applications that do not need an engine. */
export async function executeTool(
  catalog: ToolCatalog,
  options: ExecuteToolOptions,
): Promise<ToolExecutionResult> {
  const engine = new ToolExecutionEngine(
    catalog,
    omitUndefined({
      timeoutMs: options.timeoutMs,
      maxResultChars: options.maxResultChars,
      approvalProvider: options.approvalProvider,
    }),
  );
  return engine.execute(options, options);
}
