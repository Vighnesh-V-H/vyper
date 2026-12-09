import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { awaitApprovalAnswer } from "../src/cli-approval";
import type { ApprovalQuestion } from "../src/cli-approval";

/** A readline stand-in whose question never answers unless the test says so. */
class FakeQuestion extends EventEmitter implements ApprovalQuestion {
  asked = false;

  question(_query: string): Promise<string> {
    this.asked = true;
    return new Promise<string>(() => {
      // The approval wait settles through SIGINT, close, or abort instead.
    });
  }
}

describe("awaitApprovalAnswer", () => {
  test("a terminal interrupt settles the prompt as declined", async () => {
    const rl = new FakeQuestion();
    const waiting = awaitApprovalAnswer(rl, new AbortController().signal);
    expect(rl.asked).toBe(true);

    rl.emit("SIGINT");
    await expect(waiting).resolves.toBeUndefined();
  });

  test("EOF or a closed prompt settles the wait", async () => {
    const rl = new FakeQuestion();
    const waiting = awaitApprovalAnswer(rl, new AbortController().signal);

    rl.emit("close");
    await expect(waiting).resolves.toBeUndefined();
  });

  test("an abort signal settles the wait", async () => {
    const controller = new AbortController();
    const rl = new FakeQuestion();
    const waiting = awaitApprovalAnswer(rl, controller.signal);

    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
  });
});
