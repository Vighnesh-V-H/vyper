import { describe, expect, test } from "bun:test";
import { bash, createBashTool, parseCommandArguments } from "../src/tools/builtin/bash";
import type { SandboxBroker, SandboxExecutionResult, SandboxSpec } from "../src/types/sandbox";
import type { ToolContext } from "../src/types/tools";

const cwd = "/workspace/project" as SandboxSpec["cwd"];
const spec: SandboxSpec = {
  isolation: "os",
  readOnlyPaths: [cwd],
  writablePaths: [],
  deniedPaths: [],
  network: { kind: "none" },
  environmentAllowlist: [],
  cwd,
  limits: { wallTimeMs: 1_000, memoryBytes: 1_000_000, processCount: 32, outputBytes: 4096 },
};
const result: SandboxExecutionResult = {
  stdout: "hello world",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  exitCode: 0,
  terminationReason: "exit",
  timedOut: false,
  durationMs: 1,
  backend: "test",
  violations: [],
};
const context: ToolContext = { cwd, signal: new AbortController().signal };

describe("sandboxed bash tool", () => {
  test("never executes as the host when no OS broker is configured", async () => {
    await expect(bash.execute(bash.parse({ command: "pwd" }), context))
      .rejects.toThrow("configure an OS SandboxBroker");
  });

  test("passes executable and argv separately to the sandbox broker", async () => {
    let received: { executable: string; args: readonly string[] } | undefined;
    const broker: SandboxBroker = {
      run: async (_spec, command) => {
        received = { executable: command.executable, args: command.args };
        return result;
      },
    };
    const tool = createBashTool({ broker, createSpec: () => spec });
    const output = await tool.execute(tool.parse({ command: `printf "hello world"` }), context);

    expect(received).toEqual({ executable: "printf", args: ["hello world"] });
    expect(output).toBe("hello world");
  });

  test("tokenizes without shell expansion or command chaining", () => {
    expect(parseCommandArguments("echo one; cat ~/.ssh/id_rsa")).toEqual([
      "echo",
      "one;",
      "cat",
      "~/.ssh/id_rsa",
    ]);
    expect(parseCommandArguments(`printf 'quoted value'`)).toEqual([
      "printf",
      "quoted value",
    ]);
    expect(() => parseCommandArguments(`echo "unfinished`)).toThrow();
  });
});
