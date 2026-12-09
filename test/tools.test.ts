import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clockTool } from "../src/tools/builtin/clock";
import { deleteFile } from "../src/tools/builtin/delete";
import { grep } from "../src/tools/builtin/grep";
import { read } from "../src/tools/builtin/read";
import { executeTool } from "../src/tools/executor";
import { ToolRegistry } from "../src/tools/registry";
import { validateToolDefinition } from "../src/tools/validation";
import { MAX_TOOL_FILE_BYTES } from "../src/tools/file-access";
import { ToolExecutionErrorKind } from "../src/types";
import type { ToolApprovalOutcome } from "../src/types/tools";
import { asToolCallId } from "../src/types/ids";

const catalog = new ToolRegistry([clockTool, grep, read, deleteFile]);
const cwd = process.cwd();
const signal = new AbortController().signal;
let nextCallId = 0;

function runTool(
  name: string,
  arguments_: unknown,
  workingDirectory = cwd,
) {
  return executeTool(catalog, {
    callId: asToolCallId(`test-${++nextCallId}`),
    name,
    arguments: arguments_,
    cwd: workingDirectory,
    signal,
  });
}

async function withTempDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vyper-tools-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("tool argument validation", () => {
  test("accepts valid read arguments and omits absent optional fields", () => {
    expect(read.parse({ path: "package.json" })).toEqual({
      path: "package.json",
    });
    expect(read.parse({ path: "src", offset: 2, limit: 5 })).toEqual({
      path: "src",
      offset: 2,
      limit: 5,
    });
  });

  test("rejects missing, blank, and non-positive arguments", () => {
    expect(() => read.parse({})).toThrow();
    expect(() => read.parse({ path: "  " })).toThrow();
    expect(() => read.parse({ path: "src", offset: 0 })).toThrow();
    expect(() => read.parse({ path: "src", limit: 1.5 })).toThrow();
    expect(() => deleteFile.parse({})).toThrow();
    expect(() => deleteFile.parse({ path: "  " })).toThrow();
  });
});

describe("tool execution", () => {
  test("executes a valid tool", async () => {
    const result = await runTool("clock", {});

    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test("reports unknown tools", async () => {
    const result = await runTool("missing", {});

    expect(result.isError).toBe(true);
    expect(result.errorKind).toBe(ToolExecutionErrorKind.UnknownTool);
  });

  test("reports invalid arguments", async () => {
    const result = await runTool("read", {});

    expect(result.isError).toBe(true);
    expect(result.errorKind).toBe(ToolExecutionErrorKind.InvalidArguments);
  });

  test("requires human approval before deleting a file", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "remove-me.txt");
      await writeFile(target, "keep unless approved");
      const result = await executeTool(catalog, {
        callId: asToolCallId(`test-${++nextCallId}`),
        name: "delete",
        arguments: { path: "remove-me.txt" },
        cwd: directory,
        signal,
      });

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.ApprovalRequired);
      await expect(access(target)).resolves.toBeNull();
    });
  });

  test("deletes only after explicit approval and exposes the requested action", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "remove-me.txt");
      await writeFile(target, "delete me");
      let request: unknown;
      const result = await executeTool(catalog, {
        callId: asToolCallId(`test-${++nextCallId}`),
        name: "delete",
        arguments: { path: "remove-me.txt" },
        cwd: directory,
        signal,
        approvalProvider: {
          request: async (approval) => {
            request = approval;
            return { kind: "approved" };
          },
        },
      });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("remove-me.txt");
      expect(request).toMatchObject({
        toolName: "delete",
        display: 'Delete file "remove-me.txt"',
        reason: "File deletion is destructive and cannot be undone.",
      });
      await expect(access(target)).rejects.toThrow();
    });
  });

  test("does not delete after a human declines", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "keep.txt");
      await writeFile(target, "keep me");
      const result = await executeTool(catalog, {
        callId: asToolCallId(`test-${++nextCallId}`),
        name: "delete",
        arguments: { path: "keep.txt" },
        cwd: directory,
        signal,
        approvalProvider: {
          request: async () => ({ kind: "declined", reason: "not now" }),
        },
      });

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.ApprovalDeclined);
      expect(result.content).toContain("not now");
      await expect(access(target)).resolves.toBeNull();
    });
  });

  test("cannot delete a path outside the working directory, even after approval", async () => {
    await withTempDirectory(async (root) => {
      const directory = join(root, "workspace");
      const outside = join(root, "outside.txt");
      await mkdir(directory);
      await writeFile(outside, "protected");
      const result = await executeTool(catalog, {
        callId: asToolCallId(`test-${++nextCallId}`),
        name: "delete",
        arguments: { path: "../outside.txt" },
        cwd: directory,
        signal,
        approvalProvider: { request: async () => ({ kind: "approved" }) },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        "Path must stay inside the working directory",
      );
      await expect(access(outside)).resolves.toBeNull();
    });
  });

  test("cancels a pending approval without executing the tool", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "keep.txt");
      await writeFile(target, "keep until approval");
      const controller = new AbortController();
      let approvalSignal: AbortSignal | undefined;
      let releaseApproval: ((outcome: ToolApprovalOutcome) => void) | undefined;
      let notifyApprovalStarted: () => void = () => {};
      const approvalStarted = new Promise<void>((resolve) => {
        notifyApprovalStarted = resolve;
      });
      const execution = executeTool(catalog, {
        callId: asToolCallId(`test-${++nextCallId}`),
        name: "delete",
        arguments: { path: "keep.txt" },
        cwd: directory,
        signal: controller.signal,
        approvalProvider: {
          request: (_approval, options) => {
            approvalSignal = options?.signal;
            notifyApprovalStarted();
            return new Promise((resolve) => {
              releaseApproval = resolve;
            });
          },
        },
      });

      await approvalStarted;
      expect(approvalSignal).toBe(controller.signal);
      controller.abort();
      const result = await execution;

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.Cancelled);
      releaseApproval?.({ kind: "approved" });
      await Promise.resolve();
      await expect(access(target)).resolves.toBeNull();
    });
  });

  test("rejects invalid nested parameter schemas", () => {
    expect(() =>
      validateToolDefinition({
        name: "invalid",
        description: "Invalid nested schema",
        parameters: {
          type: "object",
          properties: {
            value: { type: "not-a-json-schema-type" },
          },
        },
        parse: (input: unknown) => input,
        execute: () => undefined,
        render: () => "",
      }),
    ).toThrow();
  });

  test("rejects paths outside the working directory", async () => {
    const result = await runTool("read", { path: "../outside.txt" });

    expect(result.isError).toBe(true);
    expect(result.errorKind).toBe(ToolExecutionErrorKind.Execution);
    expect(result.content).toContain(
      "Path must stay inside the working directory",
    );
  });

  test("blocks credential files while preserving source files during grep", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(join(directory, ".env"), "API_KEY=do-not-return\n");
      await mkdir(join(directory, ".aws"));
      await mkdir(join(directory, ".git"));
      await writeFile(join(directory, ".aws", "credentials"), "token=also-private\n");
      await writeFile(join(directory, ".git", "config"), "url=git-secret\n");
      await writeFile(join(directory, "source.ts"), "const ready = true;\n");
      await writeFile(join(directory, "tokens.ts"), "const ready = true;\n");
      await writeFile(join(directory, "secrets.test.ts"), "const ready = true;\n");

      const directRead = await runTool("read", { path: ".env" }, directory);
      expect(directRead.isError).toBe(true);
      expect(directRead.content).toContain("credential or sensitive configuration");
      const nestedRead = await runTool("read", { path: ".aws/credentials" }, directory);
      expect(nestedRead.isError).toBe(true);
      const gitRead = await runTool("read", { path: ".git/config" }, directory);
      expect(gitRead.isError).toBe(true);
      const sourceRead = await runTool("read", { path: "tokens.ts" }, directory);
      expect(sourceRead.isError).toBe(false);

      const search = await runTool("grep", { pattern: "API_KEY|token|ready" }, directory);
      expect(search.isError).toBe(false);
      expect(search.content).toContain("source.ts:1: const ready = true;");
      expect(search.content).toContain("tokens.ts:1: const ready = true;");
      expect(search.content).toContain("secrets.test.ts:1: const ready = true;");
      expect(search.content).not.toContain("do-not-return");
      expect(search.content).not.toContain("also-private");
      expect(search.content).not.toContain("git-secret");
    });
  });

  test("checks sensitive names relative to the project root", async () => {
    await withTempDirectory(async (directory) => {
      const projectRoot = join(directory, "tokens", "client");
      await mkdir(join(projectRoot, "src"), { recursive: true });
      await writeFile(join(projectRoot, "src", "index.ts"), "export const ready = true;\n");

      const readResult = await runTool("read", { path: "src/index.ts" }, projectRoot);
      expect(readResult.isError).toBe(false);
      expect(readResult.content).toContain("export const ready = true;");

      const grepResult = await runTool("grep", { pattern: "ready" }, projectRoot);
      expect(grepResult.isError).toBe(false);
      expect(grepResult.content).toContain(`${join("src", "index.ts")}:1: export const ready = true;`);
    });
  });

  test("bounds memory when reading an oversized file", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(
        join(directory, "large.txt"),
        Buffer.alloc(MAX_TOOL_FILE_BYTES + 1, 120),
      );
      const result = await runTool("read", { path: "large.txt" }, directory);

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        `${MAX_TOOL_FILE_BYTES}-byte read limit`,
      );
    });
  });

  test("keeps complete CRLF lines when grep truncates a file", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(
        join(directory, "large.txt"),
        `match\r\n${"x".repeat(MAX_TOOL_FILE_BYTES + 1)}`,
      );
      const result = await runTool(
        "grep",
        { pattern: "^match$" },
        directory,
      );

      expect(result.content).toContain("large.txt:1: match");
      expect(result.content).toContain("... results limited");
    });
  });

  test("does not match a partial line as an empty line", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(
        join(directory, "large.txt"),
        "x".repeat(MAX_TOOL_FILE_BYTES + 1),
      );
      const result = await runTool(
        "grep",
        { pattern: "^$" },
        directory,
      );

      expect(result.content).not.toContain("large.txt:");
      expect(result.content).toContain("... results limited");
    });
  });

  test("enforces grep's byte budget across files", async () => {
    await withTempDirectory(async (directory) => {
      const fileBytes = Math.floor(MAX_TOOL_FILE_BYTES / 2) + 1;
      const secondFile = `${"x".repeat(fileBytes)}\nmatch\n`;
      expect(fileBytes).toBeLessThan(MAX_TOOL_FILE_BYTES);
      expect(Buffer.byteLength(secondFile)).toBeLessThan(MAX_TOOL_FILE_BYTES);
      expect(fileBytes + Buffer.byteLength(secondFile)).toBeGreaterThan(
        MAX_TOOL_FILE_BYTES,
      );
      await writeFile(join(directory, "a-first.txt"), "x".repeat(fileBytes));
      await writeFile(join(directory, "z-second.txt"), secondFile);
      const result = await runTool(
        "grep",
        { pattern: "match" },
        directory,
      );

      expect(result.content).not.toContain("match");
      expect(result.content).toContain("... results limited");
    });
  });
});
