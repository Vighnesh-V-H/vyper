import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxFailure } from "../src/errors";
import {
  buildBubblewrapArguments,
  buildSystemdRunArguments,
  createOSSandboxBroker,
  discoverSensitivePaths,
} from "../src/sandbox/os-broker";
import type {
  CanonicalPath,
  SandboxCommand,
  SandboxExecutionResult,
  SandboxSpec,
} from "../src/types/sandbox";

const workspace = "/workspace/project" as CanonicalPath;
const sandboxSpec: SandboxSpec = {
  isolation: "os",
  readOnlyPaths: [workspace],
  writablePaths: [],
  deniedPaths: [],
  network: { kind: "none" },
  environmentAllowlist: ["MODE"],
  cwd: workspace,
  limits: {
    wallTimeMs: 5_000,
    memoryBytes: 128 * 1024 * 1024,
    processCount: 64,
    outputBytes: 32 * 1024,
  },
};

const command: SandboxCommand = {
  executable: "printf",
  args: ["%s", "hello; touch /tmp/host-file"],
  environmentOverrides: { MODE: "test", UNLISTED: "not-forwarded" },
};

const systemMounts = [{ source: "/usr/bin", target: "/usr/bin" }];

describe("Linux sandbox command construction", () => {
  test("uses a systemd service with piped output", () => {
    const args = buildSystemdRunArguments(
      sandboxSpec,
      "vyper-sandbox-test.service",
      "/usr/bin/$BWRAP",
      ["--setenv", "ARG", "literal:$HOME ${API_KEY}", "--", "printf", "${TOKEN}"],
    );

    expect(args).toContain("--pipe");
    expect(args).not.toContain("--scope");
    expect(args).toContain("--unit=vyper-sandbox-test.service");
    expect(args).toContain("literal:$$HOME $${API_KEY}");
    expect(args.slice(-8)).toEqual([
      "--",
      "/usr/bin/$$BWRAP",
      "--setenv",
      "ARG",
      "literal:$$HOME $${API_KEY}",
      "--",
      "printf",
      "$${TOKEN}",
    ]);
  });

  test("uses namespaces, no network, a clean environment, and separate argv", () => {
    const args = buildBubblewrapArguments(sandboxSpec, command, { systemMounts });

    expect(args).toContain("--unshare-user");
    expect(args).toContain("--unshare-pid");
    expect(args).toContain("--unshare-net");
    expect(args).toContain("--clearenv");
    expect(args).toContain("--ro-bind");
    expect(args).toContain(workspace);
    expect(args).toContain("--setenv");
    expect(args).toContain("MODE");
    expect(args).toContain("test");
    expect(args).not.toContain("UNLISTED");
    expect(args).not.toContain("not-forwarded");
    expect(args.slice(-6)).toEqual([
      "--chdir",
      workspace,
      "--",
      "printf",
      "%s",
      "hello; touch /tmp/host-file",
    ]);
  });

  test("preserves shell metacharacters as a single ordinary argument", () => {
    const args = buildBubblewrapArguments(sandboxSpec, command, { systemMounts });
    expect(args.slice(-4)).toEqual([
      "--",
      "printf",
      "%s",
      "hello; touch /tmp/host-file",
    ]);
  });

  test("applies explicit credential masks after workspace mounts", () => {
    const args = buildBubblewrapArguments(sandboxSpec, { executable: "cat", args: [".env"] }, {
      systemMounts,
      deniedMounts: [{ path: `${workspace}/.env`, kind: "file" }],
    });
    const maskedPathIndex = args.lastIndexOf(`${workspace}/.env`);
    const workspaceMountIndex = args.indexOf(workspace);

    expect(maskedPathIndex).toBeGreaterThan(workspaceMountIndex);
    expect(args.slice(maskedPathIndex - 2, maskedPathIndex + 1)).toEqual([
      "--ro-bind",
      "/dev/null",
      `${workspace}/.env`,
    ]);
  });

  test("rejects proxy networking rather than silently permitting it", () => {
    expect(() => buildBubblewrapArguments({
      ...sandboxSpec,
      network: {
        kind: "proxy",
        allowedHosts: [],
        allowLoopback: false,
        allowIpLiterals: false,
        credentialRules: [],
      },
    }, command, { systemMounts })).toThrow(SandboxFailure);
  });

  test("rejects masks outside explicit filesystem mounts", () => {
    expect(() => buildBubblewrapArguments(sandboxSpec, command, {
      systemMounts,
      deniedMounts: [{ path: "/home/alice/.ssh", kind: "directory" }],
    })).toThrow("Credential masks must be beneath an explicitly mounted path");
  });

  test("blocks credential-like environment overrides", () => {
    expect(() => buildBubblewrapArguments(sandboxSpec, {
      executable: "printenv",
      args: [],
      environmentOverrides: { GOOGLE_API_KEY: "secret" },
    }, { systemMounts })).toThrow("Credential-like environment variable");
  });

  test("discovers common credential paths at nested depths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vyper-sandbox-"));
    try {
      await mkdir(join(directory, ".config", "cloud"), { recursive: true });
      await mkdir(join(directory, ".git"), { recursive: true });
      await mkdir(join(directory, "services", "api"), { recursive: true });
      await writeFile(join(directory, ".env.local"), "API_KEY=hidden");
      await writeFile(join(directory, ".git", "config"), "[remote]\nurl=secret\n");
      await writeFile(join(directory, ".config", "cloud", "credentials.json"), "{}");
      await writeFile(join(directory, "services", "api", "private-key.pem"), "key");
      await writeFile(join(directory, "services", "api", "index.ts"), "export {};");
      await writeFile(join(directory, "services", "api", "tokens.ts"), "export {};");
      await writeFile(join(directory, "services", "api", "secrets.test.ts"), "export {};");

      const sensitive = await discoverSensitivePaths(directory);
      expect(sensitive).toContain(join(directory, ".env.local"));
      expect(sensitive).toContain(join(directory, ".config"));
      expect(sensitive).toContain(join(directory, ".git"));
      expect(sensitive).toContain(join(directory, "services", "api", "private-key.pem"));
      expect(sensitive).not.toContain(join(directory, "services", "api", "index.ts"));
      expect(sensitive).not.toContain(join(directory, "services", "api", "tokens.ts"));
      expect(sensitive).not.toContain(join(directory, "services", "api", "secrets.test.ts"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("fails closed when the current OS has no verified backend", async () => {
    if (process.platform === "linux") return;
    await expect(createOSSandboxBroker().run(sandboxSpec, command))
      .rejects.toThrow(`No verified OS command sandbox backend is available for '${process.platform}'`);
  });
});
