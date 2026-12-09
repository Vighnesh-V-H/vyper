import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix as path } from "node:path";
import { SandboxFailure } from "../errors";
import type {
  SandboxBroker,
  SandboxCommand,
  SandboxExecutionResult,
  SandboxSpec,
} from "../types/sandbox";
import { isMissingPath } from "../util/fs-errors";
import { isSensitiveName } from "../util/sensitive-path";
import {
  buildBubblewrapArguments,
  buildSystemdRunArguments,
} from "./bubblewrap";
import type { DeniedMount, SystemMount } from "./bubblewrap";
import {
  DEFAULT_BWRAP_PATH,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STDIN_BYTES,
  DEFAULT_SYSTEMCTL_PATH,
  DEFAULT_SYSTEMD_RUN_PATH,
  MAX_TIMER_DELAY_MS,
  NEVER_MOUNT_ROOTS,
  SYSTEM_DIRECTORIES,
} from "./constants";
import { discoverSensitivePaths } from "./credential-scan";
import { backendUnavailable } from "./failure";
import { isWithin, mountDepth, normalizeSandboxPath } from "./paths";
import { validateSpecAndCommand } from "./validation";

export interface OSCommandSandboxBrokerOptions {
  readonly bubblewrapPath?: string;
  readonly systemdRunPath?: string;
  readonly systemctlPath?: string;
  /** Hard cap on captured stdout + stderr, even if a profile asks for more. */
  readonly maxCapturedOutputBytes?: number;
  readonly maxStdinBytes?: number;
}

/**
 * Linux OS sandbox backed by bubblewrap namespaces and a transient systemd service.
 * The systemd cgroup enforces memory/task limits; lack of either prerequisite
 * is a hard failure, never an unsandboxed fallback.
 */
export class LinuxSandboxBroker implements SandboxBroker {
  readonly #bubblewrapPath: string;
  readonly #systemdRunPath: string;
  readonly #systemctlPath: string;
  readonly #maxCapturedOutputBytes: number;
  readonly #maxStdinBytes: number;

  constructor(options: OSCommandSandboxBrokerOptions = {}) {
    this.#bubblewrapPath = options.bubblewrapPath ?? DEFAULT_BWRAP_PATH;
    this.#systemdRunPath = options.systemdRunPath ?? DEFAULT_SYSTEMD_RUN_PATH;
    this.#systemctlPath = options.systemctlPath ?? DEFAULT_SYSTEMCTL_PATH;
    this.#maxCapturedOutputBytes = options.maxCapturedOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#maxStdinBytes = options.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
    if (!Number.isSafeInteger(this.#maxCapturedOutputBytes) || this.#maxCapturedOutputBytes <= 0) {
      throw new RangeError("maxCapturedOutputBytes must be a positive safe integer.");
    }
    if (!Number.isSafeInteger(this.#maxStdinBytes) || this.#maxStdinBytes < 0) {
      throw new RangeError("maxStdinBytes must be a non-negative safe integer.");
    }
  }

  async run(
    spec: SandboxSpec,
    command: SandboxCommand,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<SandboxExecutionResult> {
    validateSpecAndCommand(spec, command);
    if (process.platform !== "linux") {
      throw backendUnavailable("The bubblewrap sandbox backend can only run on Linux.");
    }
    if (spec.isolation !== "os") {
      throw backendUnavailable("VM isolation requires a separate VM backend.");
    }
    if (spec.network.kind !== "none") {
      throw backendUnavailable("Network access is disabled; this backend does not implement network proxies.");
    }
    if (options.signal?.aborted) {
      throw new SandboxFailure("cancelled", "Sandbox execution was cancelled before launch.");
    }
    if (spec.limits.outputBytes > this.#maxCapturedOutputBytes) {
      throw backendUnavailable("The requested output limit exceeds this backend's configured capture limit.");
    }
    if (command.stdin !== undefined && Buffer.byteLength(command.stdin) > this.#maxStdinBytes) {
      throw backendUnavailable("Command input exceeds the sandbox backend's configured limit.");
    }

    const systemMounts = await this.#systemMounts();
    const deniedMounts = await this.#deniedMounts(spec);
    const bubblewrapArgs = buildBubblewrapArguments(spec, command, { systemMounts, deniedMounts });
    const unitName = `vyper-sandbox-${randomUUID()}.service`;
    const systemdArgs = buildSystemdRunArguments(
      spec,
      unitName,
      this.#bubblewrapPath,
      bubblewrapArgs,
    );
    const outerEnvironment = this.#systemdEnvironment();
    const startedAt = Date.now();
    const result = await this.#captureProcess({
      executable: this.#systemdRunPath,
      args: systemdArgs,
      cwd: spec.cwd,
      environment: outerEnvironment,
      stdin: command.stdin,
      outputLimit: spec.limits.outputBytes,
      wallTimeMs: spec.limits.wallTimeMs,
      signal: options.signal,
      unitName,
    });

    if (result.terminationReason === "cancelled") {
      throw new SandboxFailure("cancelled", "Sandbox execution was cancelled.");
    }
    return {
      ...result,
      durationMs: Date.now() - startedAt,
      backend: "linux-bubblewrap-systemd",
    };
  }

  async #systemMounts(): Promise<SystemMount[]> {
    const mounts: SystemMount[] = [];
    const seenTargets = new Set<string>();
    for (const directory of SYSTEM_DIRECTORIES) {
      try {
        const directoryStat = await stat(directory);
        if (!directoryStat.isDirectory() || seenTargets.has(directory)) continue;
        const source = await realpath(directory);
        mounts.push({ source, target: directory });
        seenTargets.add(directory);
      } catch (error) {
        if (isMissingPath(error)) continue;
        throw backendUnavailable("Unable to prepare read-only system command directories.", error);
      }
    }
    if (!mounts.some((mount) => mount.target === "/usr/bin" || mount.target === "/bin")) {
      throw backendUnavailable("No standard Linux executable directory is available to the sandbox.");
    }
    return mounts;
  }

  async #deniedMounts(spec: SandboxSpec): Promise<DeniedMount[]> {
    const allowedRoots = [...spec.readOnlyPaths, ...spec.writablePaths];
    for (const root of allowedRoots) await this.#validateAllowedRoot(root);
    try {
      if (!(await stat(spec.cwd)).isDirectory()) {
        throw backendUnavailable("The sandbox working directory must be a directory.");
      }
    } catch (error) {
      if (error instanceof SandboxFailure) throw error;
      throw backendUnavailable("The sandbox working directory is unavailable.", error);
    }

    const paths = new Set<string>();
    for (const deniedPath of spec.deniedPaths) paths.add(normalizeSandboxPath(deniedPath));

    // Mask common credential paths at every depth. If a mounted tree is too
    // large or unreadable to inspect within the budget, fail closed rather than
    // running with an unreviewed subtree.
    const scanRoots = allowedRoots.filter((root) =>
      !allowedRoots.some((other) => other !== root && isWithin(other, root))
    );
    for (const root of scanRoots) {
      const rootStat = await lstat(root).catch((error: unknown) => {
        throw backendUnavailable("An allowed filesystem path is unavailable.", error);
      });
      if (rootStat.isSymbolicLink() || await realpath(root) !== root) {
        throw backendUnavailable("Allowed paths must be canonical and must not contain symlinks.");
      }
      if (rootStat.isDirectory()) {
        for (const sensitivePath of await discoverSensitivePaths(root)) paths.add(sensitivePath);
      }
    }

    const existing: DeniedMount[] = [];
    for (const deniedPath of paths) {
      const normalized = normalizeSandboxPath(deniedPath);
      const coveringRoot = allowedRoots.find((root) => isWithin(root, normalized));
      if (!coveringRoot) {
        if (allowedRoots.some((root) => isWithin(normalized, root))) {
          throw backendUnavailable("A denied path contains an allowed mount and cannot be safely masked.");
        }
        continue;
      }
      if (normalized === coveringRoot) {
        throw backendUnavailable("A denied path overlaps an allowed mount.");
      }
      if (normalized === spec.cwd || isWithin(normalized, spec.cwd)) {
        throw backendUnavailable("The sandbox working directory is within a denied path.");
      }

      let pathStat;
      try {
        pathStat = await lstat(normalized);
      } catch (error) {
        if (isMissingPath(error)) continue;
        throw backendUnavailable("Unable to inspect a denied filesystem path.", error);
      }
      if (pathStat.isSymbolicLink()) {
        throw backendUnavailable("A denied path is a symbolic link and cannot be masked safely.");
      }
      existing.push({ path: normalized, kind: pathStat.isDirectory() ? "directory" : "file" });
    }

    // A masked directory already hides every more-specific denied entry.
    existing.sort((left, right) => mountDepth(left.path) - mountDepth(right.path));
    return existing.filter((entry, index) =>
      !existing.slice(0, index).some((parent) =>
        parent.kind === "directory" && isWithin(parent.path, entry.path)
      )
    );
  }

  async #validateAllowedRoot(root: string): Promise<void> {
    const normalized = normalizeSandboxPath(root);
    if (NEVER_MOUNT_ROOTS.has(normalized)) {
      throw backendUnavailable(`Mounting the sensitive host directory '${normalized}' is forbidden.`);
    }
    const home = normalizeSandboxPath(homedir());
    if (normalized === home || isSensitiveName(path.basename(normalized))) {
      throw backendUnavailable("Mounting a host home or credential directory is forbidden.");
    }
    for (const forbidden of ["/etc", "/root", "/Users", "/proc", "/sys", "/dev", "/run", "/var", "/tmp", "/mnt", "/media", "/boot"]) {
      if (isWithin(forbidden, normalized)) {
        throw backendUnavailable(`Mounting paths beneath '${forbidden}' is forbidden.`);
      }
    }
    for (const systemDirectory of SYSTEM_DIRECTORIES) {
      if (isWithin(systemDirectory, normalized) || isWithin(normalized, systemDirectory)) {
        throw backendUnavailable("Application mounts may not overlap host system command directories.");
      }
    }
    try {
      const rootStat = await lstat(normalized);
      if (rootStat.isSymbolicLink() || await realpath(normalized) !== normalized) {
        throw backendUnavailable("Allowed paths must be canonical and must not contain symlinks.");
      }
    } catch (error) {
      if (error instanceof SandboxFailure) throw error;
      throw backendUnavailable("An allowed filesystem path is unavailable.", error);
    }
  }

  #systemdEnvironment(): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
    };
    // These are needed only by systemd-run to reach the trusted user manager.
    // bubblewrap's --clearenv removes them before starting the untrusted command.
    for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
      const value = process.env[name];
      if (value !== undefined && !value.includes("\0")) environment[name] = value;
    }
    return environment;
  }

  async #captureProcess(input: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly stdin: string | undefined;
    readonly outputLimit: number;
    readonly wallTimeMs: number;
    readonly signal: AbortSignal | undefined;
    readonly unitName: string;
  }): Promise<Omit<SandboxExecutionResult, "backend" | "durationMs">> {
    return await new Promise((resolve, reject) => {
      let timedOut = false;
      let outputLimited = false;
      let cancelled = false;
      let spawnFailure: Error | undefined;
      let totalBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutTruncated = false;
      let stderrTruncated = false;
      const stdoutDecoder = new TextDecoder();
      const stderrDecoder = new TextDecoder();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timerStartedAt = Date.now();
      let timerRemaining = input.wallTimeMs;
      let closed = false;
      let stopPromise: Promise<void> | undefined;

      const child = spawn(input.executable, [...input.args], {
        cwd: input.cwd,
        env: input.environment,
        shell: false,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const killTree = (): void => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const stopUnit = (): Promise<void> => {
        if (stopPromise !== undefined) return stopPromise;
        stopPromise = new Promise((resolveStop) => {
          let finished = false;
          let stopTimer: ReturnType<typeof setTimeout> | undefined;
          let stopper: ReturnType<typeof spawn> | undefined;
          const finish = (): void => {
            if (finished) return;
            finished = true;
            if (stopTimer !== undefined) clearTimeout(stopTimer);
            resolveStop();
          };
          try {
            stopper = spawn(this.#systemctlPath, [
              "--user",
              "kill",
              "--signal=KILL",
              "--kill-whom=all",
              input.unitName,
            ], {
              env: input.environment,
              shell: false,
              stdio: "ignore",
            });
          } catch {
            finish();
            return;
          }
          stopper.on("error", finish);
          stopper.on("close", finish);
          stopTimer = setTimeout(() => {
            stopper?.kill("SIGKILL");
            finish();
          }, 2_000);
        });
        return stopPromise;
      };
      const terminate = (reason: "timeout" | "output-limit" | "cancelled"): void => {
        if (closed) return;
        if (reason === "timeout") timedOut = true;
        else if (reason === "output-limit") outputLimited = true;
        else cancelled = true;
        killTree();
        void stopUnit();
      };
      const scheduleTimeout = (): void => {
        timerStartedAt = Date.now();
        const delay = Math.min(timerRemaining, MAX_TIMER_DELAY_MS);
        timer = setTimeout(() => {
          timerRemaining -= Date.now() - timerStartedAt;
          if (timerRemaining <= 0) terminate("timeout");
          else scheduleTimeout();
        }, delay);
      };
      scheduleTimeout();

      const onAbort = (): void => terminate("cancelled");
      input.signal?.addEventListener("abort", onAbort, { once: true });
      if (input.signal?.aborted) onAbort();

      const collect = (chunk: Buffer, target: Buffer[], stream: "stdout" | "stderr"): void => {
        const available = Math.max(0, input.outputLimit - totalBytes);
        const retained = chunk.subarray(0, available);
        if (retained.length > 0) target.push(retained);
        totalBytes += retained.length;
        if (retained.length < chunk.length) {
          if (stream === "stdout") stdoutTruncated = true;
          else stderrTruncated = true;
          terminate("output-limit");
        }
      };
      child.stdout.on("data", (chunk: Buffer) => collect(chunk, stdoutChunks, "stdout"));
      child.stderr.on("data", (chunk: Buffer) => collect(chunk, stderrChunks, "stderr"));
      child.stdin.on("error", () => {});
      child.stdin.end(input.stdin ?? "");
      child.on("error", (error) => {
        spawnFailure = error;
      });
      child.on("close", (exitCode, signal) => {
        closed = true;
        if (timer !== undefined) clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        const settle = async (): Promise<void> => {
          await stopPromise;
          if (spawnFailure !== undefined) {
            reject(backendUnavailable("Unable to launch the required Linux sandbox runtime.", spawnFailure));
            return;
          }
          if (cancelled) {
            resolve({
              stdout: stdoutDecoder.decode(Buffer.concat(stdoutChunks)),
              stderr: stderrDecoder.decode(Buffer.concat(stderrChunks)),
              stdoutTruncated,
              stderrTruncated,
              exitCode,
              ...(signal === null ? {} : { signal }),
              terminationReason: "cancelled",
              timedOut: false,
              violations: [],
            });
            return;
          }
          resolve({
            stdout: stdoutDecoder.decode(Buffer.concat(stdoutChunks)),
            stderr: stderrDecoder.decode(Buffer.concat(stderrChunks)),
            stdoutTruncated,
            stderrTruncated,
            exitCode,
            ...(signal === null ? {} : { signal }),
            terminationReason: timedOut
              ? "timeout"
              : outputLimited
                ? "output-limit"
                : signal === null
                  ? "exit"
                  : "signal",
            timedOut,
            violations: [],
          });
        };
        void settle();
      });
    });
  }
}

/** Select an OS backend. Unsupported platforms fail closed without a fallback. */
export function createOSSandboxBroker(
  options: OSCommandSandboxBrokerOptions = {},
): SandboxBroker {
  if (process.platform === "linux") return new LinuxSandboxBroker(options);
  return {
    run: async () => {
      throw backendUnavailable(
        `No verified OS command sandbox backend is available for '${process.platform}'.`,
      );
    },
  };
}
