import { describe, expect, test } from "bun:test";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverTools } from "../src/tools/discovery";
import { edit } from "../src/tools/builtin/edit";
import { write } from "../src/tools/builtin/write";
import { executeTool, ToolExecutionEngine } from "../src/tools/executor";
import { withFileLock } from "../src/tools/file-access";
import { ToolRegistry } from "../src/tools/registry";
import { ToolExecutionErrorKind } from "../src/types";
import { asToolCallId } from "../src/types/ids";
import type { ToolApprovalProvider } from "../src/types/tools";

const catalog = new ToolRegistry([write, edit]);
const signal = new AbortController().signal;
let nextCallId = 0;

const approve: ToolApprovalProvider = {
  request: async () => ({ kind: "approved" }),
};

function runTool(
  name: string,
  arguments_: unknown,
  cwd: string,
  approvalProvider: ToolApprovalProvider | null = approve,
) {
  return executeTool(catalog, {
    callId: asToolCallId(`test-${++nextCallId}`),
    name,
    arguments: arguments_,
    cwd,
    signal,
    ...(approvalProvider === null ? {} : { approvalProvider }),
  });
}

async function withTempDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vyper-write-edit-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("write tool", () => {
  test("requires approval before creating a file", async () => {
    await withTempDirectory(async (directory) => {
      const result = await runTool(
        "write",
        { path: "new.txt", content: "hello" },
        directory,
        null,
      );

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.ApprovalRequired);
      await expect(access(join(directory, "new.txt"))).rejects.toThrow();
    });
  });

  test("creates a new file after approval", async () => {
    await withTempDirectory(async (directory) => {
      const result = await runTool(
        "write",
        { path: "new.txt", content: "hello\nworld\n" },
        directory,
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain('Created file "new.txt"');
      expect(await readFile(join(directory, "new.txt"), "utf8")).toBe(
        "hello\nworld\n",
      );
    });
  });

  test("overwrites an existing file after approval", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(join(directory, "existing.txt"), "old content");
      const result = await runTool(
        "write",
        { path: "existing.txt", content: "" },
        directory,
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain('Wrote file "existing.txt"');
      expect(await readFile(join(directory, "existing.txt"), "utf8")).toBe("");
    });
  });

  test("rejects absolute and outside paths", async () => {
    await withTempDirectory(async (root) => {
      const directory = join(root, "workspace");
      const outside = join(root, "outside.txt");
      await mkdir(directory);
      await writeFile(outside, "protected");

      const absolute = await runTool(
        "write",
        { path: outside, content: "changed" },
        directory,
      );
      expect(absolute.isError).toBe(true);
      expect(absolute.content).toContain("Path must stay inside");

      const relative = await runTool(
        "write",
        { path: "../outside.txt", content: "changed" },
        directory,
      );
      expect(relative.isError).toBe(true);
      expect(relative.content).toContain("Path must stay inside");
      expect(await readFile(outside, "utf8")).toBe("protected");
    });
  });

  test("blocks credential paths", async () => {
    await withTempDirectory(async (directory) => {
      const result = await runTool(
        "write",
        { path: ".env", content: "API_KEY=secret" },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("credential or sensitive configuration");
      await expect(access(join(directory, ".env"))).rejects.toThrow();
    });
  });

  test("requires the parent directory to exist", async () => {
    await withTempDirectory(async (directory) => {
      const result = await runTool(
        "write",
        { path: "missing/nested.txt", content: "hello" },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Parent directory does not exist");
    });
  });

  test("refuses to replace a directory", async () => {
    await withTempDirectory(async (directory) => {
      await mkdir(join(directory, "folder"));
      const result = await runTool(
        "write",
        { path: "folder", content: "hello" },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Only regular files can be written");
    });
  });

  test("rejects content above the write limit", async () => {
    await withTempDirectory(async (directory) => {
      const result = await runTool(
        "write",
        { path: "large.txt", content: "x".repeat(2_000_001) },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.InvalidArguments);
      expect(result.content).toContain("write limit");
      await expect(access(join(directory, "large.txt"))).rejects.toThrow();
    });
  });
});

describe("edit tool", () => {
  test("requires approval before editing", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "file.txt");
      await writeFile(target, "hello");
      const result = await runTool(
        "edit",
        { path: "file.txt", oldString: "hello", newString: "goodbye" },
        directory,
        null,
      );

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.ApprovalRequired);
      expect(await readFile(target, "utf8")).toBe("hello");
    });
  });

  test("replaces a unique match", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(join(directory, "file.txt"), "const before = true;\n");
      const result = await runTool(
        "edit",
        {
          path: "file.txt",
          oldString: "before",
          newString: "after",
        },
        directory,
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain('Edited file "file.txt" (1 replacement');
      expect(await readFile(join(directory, "file.txt"), "utf8")).toBe(
        "const after = true;\n",
      );
    });
  });

  test("rejects a non-unique match unless replaceAll is set", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "file.txt");
      await writeFile(target, "x x");
      const result = await runTool(
        "edit",
        { path: "file.txt", oldString: "x", newString: "y" },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.errorKind).toBe(ToolExecutionErrorKind.Execution);
      expect(result.content).toContain("occurs 2 times");
      expect(await readFile(target, "utf8")).toBe("x x");
    });
  });

  test("replaces every occurrence when replaceAll is true", async () => {
    await withTempDirectory(async (directory) => {
      await writeFile(join(directory, "file.txt"), "x x");
      const result = await runTool(
        "edit",
        {
          path: "file.txt",
          oldString: "x",
          newString: "y",
          replaceAll: true,
        },
        directory,
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("2 replacements");
      expect(await readFile(join(directory, "file.txt"), "utf8")).toBe("y y");
    });
  });

  test("reports a missing oldString without changing the file", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "file.txt");
      await writeFile(target, "abc");
      const result = await runTool(
        "edit",
        { path: "file.txt", oldString: "z", newString: "y" },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("oldString was not found");
      expect(await readFile(target, "utf8")).toBe("abc");
    });
  });

  test("rejects empty or unchanged replacement arguments", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "file.txt");
      await writeFile(target, "abc");

      const empty = await runTool(
        "edit",
        { path: "file.txt", oldString: "", newString: "x" },
        directory,
      );
      expect(empty.isError).toBe(true);
      expect(empty.errorKind).toBe(ToolExecutionErrorKind.InvalidArguments);

      const unchanged = await runTool(
        "edit",
        { path: "file.txt", oldString: "abc", newString: "abc" },
        directory,
      );
      expect(unchanged.isError).toBe(true);
      expect(unchanged.errorKind).toBe(ToolExecutionErrorKind.InvalidArguments);
      expect(await readFile(target, "utf8")).toBe("abc");
    });
  });

  test("reports a missing file", async () => {
    await withTempDirectory(async (directory) => {
      const result = await runTool(
        "edit",
        { path: "missing.txt", oldString: "a", newString: "b" },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("File not found: missing.txt");
    });
  });

  test("matches literal text across CRLF line endings", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "file.txt");
      await writeFile(target, "a\r\nb\r\n");
      const result = await runTool(
        "edit",
        { path: "file.txt", oldString: "a\r\n", newString: "c\r\n" },
        directory,
      );

      expect(result.isError).toBe(false);
      expect(await readFile(target, "utf8")).toBe("c\r\nb\r\n");
    });
  });

  test("rejects an oversized replaceAll result before building it", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "large.txt");
      const content = "x".repeat(1_000_000);
      await writeFile(target, content);
      const result = await runTool(
        "edit",
        {
          path: "large.txt",
          oldString: "x",
          newString: "y".repeat(10),
          replaceAll: true,
        },
        directory,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("would exceed");
      expect(await readFile(target, "utf8")).toBe(content);
    });
  });
});

describe("file permissions", () => {
  test.skipIf(process.platform === "win32")(
    "preserves private mode when overwriting and editing",
    async () => {
      await withTempDirectory(async (directory) => {
        const target = join(directory, "private.txt");
        await writeFile(target, "secret", { mode: 0o600 });

        const written = await runTool(
          "write",
          { path: "private.txt", content: "updated" },
          directory,
        );
        expect(written.isError).toBe(false);
        expect((await stat(target)).mode & 0o777).toBe(0o600);

        const edited = await runTool(
          "edit",
          {
            path: "private.txt",
            oldString: "updated",
            newString: "edited",
          },
          directory,
        );
        expect(edited.isError).toBe(false);
        expect((await stat(target)).mode & 0o777).toBe(0o600);
      });
    },
  );
});

describe("concurrency", () => {
  test("serializes operations for the same path", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });

    const first = withFileLock("lock-target", async () => {
      events.push("first:start");
      notifyFirstStarted();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("first:end");
    });
    await firstStarted;

    const second = withFileLock("lock-target", async () => {
      events.push("second:start");
    });
    await Promise.resolve();
    expect(events).toEqual(["first:start"]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  test("serializes concurrent edits to the same file", async () => {
    await withTempDirectory(async (directory) => {
      const target = join(directory, "file.txt");
      const engine = new ToolExecutionEngine(catalog, {
        concurrency: 2,
        approvalProvider: approve,
      });

      for (let iteration = 0; iteration < 5; iteration++) {
        await writeFile(target, "left right");
        const results = await engine.executeMany(
          [
            {
              callId: asToolCallId(`concurrent-${iteration}-left`),
              name: "edit",
              arguments: {
                path: "file.txt",
                oldString: "left",
                newString: "LEFT",
              },
            },
            {
              callId: asToolCallId(`concurrent-${iteration}-right`),
              name: "edit",
              arguments: {
                path: "file.txt",
                oldString: "right",
                newString: "RIGHT",
              },
            },
          ],
          { cwd: directory, signal },
        );

        expect(results.every((result) => !result.isError)).toBe(true);
        expect(await readFile(target, "utf8")).toBe("LEFT RIGHT");
      }
    });
  });
});

describe("path safety", () => {
  test.skipIf(process.platform === "win32")(
    "refuses to write through a symbolic link",
    async () => {
      await withTempDirectory(async (directory) => {
        const target = join(directory, "target.txt");
        await writeFile(target, "original");
        await symlink(target, join(directory, "link.txt"));

        const result = await runTool(
          "write",
          { path: "link.txt", content: "changed" },
          directory,
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain("symbolic links");
        expect(await readFile(target, "utf8")).toBe("original");
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "refuses to write through a symlinked directory that escapes the root",
    async () => {
      await withTempDirectory(async (root) => {
        const directory = join(root, "workspace");
        const outside = join(root, "outside");
        await mkdir(directory);
        await mkdir(outside);
        await symlink(outside, join(directory, "escape"));

        const result = await runTool(
          "write",
          { path: "escape/file.txt", content: "changed" },
          directory,
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain("Path must stay inside");
        await expect(access(join(outside, "file.txt"))).rejects.toThrow();
      });
    },
  );
});

describe("builtin discovery", () => {
  test("includes write and edit", () => {
    const names = discoverTools().map((tool) => tool.name);
    expect(names).toContain("write");
    expect(names).toContain("edit");
  });
});
