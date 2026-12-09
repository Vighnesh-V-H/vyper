import { describe, expect, test } from "bun:test";
import { defineSandboxedCommandTool } from "../src/tools/sandboxed-command";
import type { SandboxBroker, SandboxSpec } from "../src/types/sandbox";
import type { ToolContext } from "../src/types/tools";

const cwd = "/workspace" as SandboxSpec["cwd"];
const spec: SandboxSpec = {
  isolation: "os",
  readOnlyPaths: [cwd],
  writablePaths: [],
  deniedPaths: [],
  network: { kind: "none" },
  environmentAllowlist: [],
  cwd,
  limits: { wallTimeMs: 1000, memoryBytes: 1_000_000, processCount: 16, outputBytes: 1024 },
};
const context: ToolContext = { cwd, signal: new AbortController().signal };
const parameters = {
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
} as const;

describe("defineSandboxedCommandTool", () => {
  test("routes arbitrary command-backed tools through the broker", async () => {
    let called = false;
    const broker: SandboxBroker = {
      run: async (receivedSpec, command) => {
        called = true;
        expect(receivedSpec).toBe(spec);
        expect(command).toEqual({ executable: "formatter", args: ["--check", "src"] });
        return {
          stdout: "clean",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          exitCode: 0,
          terminationReason: "exit",
          timedOut: false,
          durationMs: 5,
          backend: "test",
          violations: [],
        };
      },
    };
    const tool = defineSandboxedCommandTool({
      name: "format-check",
      description: "Run formatter checks in a sandbox.",
      parameters,
      parse(input) {
        if (typeof input !== "object" || input === null || !("value" in input) || input.value !== "src") {
          throw new Error("invalid value");
        }
        return { value: input.value };
      },
      broker,
      plan: () => ({ spec, command: { executable: "formatter", args: ["--check", "src"] } }),
      result: (_args, execution) => execution.stdout,
      render: (_args, output) => output,
    });

    const output = await tool.execute(tool.parse({ value: "src" }), context);
    expect(called).toBe(true);
    expect(output).toBe("clean");
  });
});
