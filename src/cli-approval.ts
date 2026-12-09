/** Minimal readline surface needed to await one approval answer. */
export interface ApprovalQuestion {
  once(event: "SIGINT" | "close", listener: () => void): unknown;
  off(event: "SIGINT" | "close", listener: () => void): unknown;
  question(query: string): Promise<string>;
}

/**
 * Await an approval answer, treating an interrupt, EOF, or cancellation as a
 * decline. A plain readline question would otherwise keep the turn waiting
 * after the prompt was closed.
 */
export function awaitApprovalAnswer(
  rl: ApprovalQuestion,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      rl.off("SIGINT", onInterrupt);
      rl.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onInterrupt = (): void => finish(undefined);
    const onClose = (): void => finish(undefined);
    const onAbort = (): void => finish(undefined);

    rl.once("SIGINT", onInterrupt);
    rl.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    void rl.question("Proceed? [y/N] ").then(finish, onClose);
  });
}
