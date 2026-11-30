import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join as hostJoin, posix as path } from "node:path";
import { SandboxFailure } from "../errors";
import type {
  SandboxBroker,
  SandboxCommand,
  SandboxExecutionResult,
  SandboxSpec,
} from "../types/sandbox";

const DEFAULT_BWRAP_PATH = "/usr/bin/bwrap";
const DEFAULT_SYSTEMD_RUN_PATH = "/usr/bin/systemd-run";
const DEFAULT_SYSTEMCTL_PATH = "/usr/bin/systemctl";
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const MAX_COMMAND_BYTES = 128 * 1024;
const MAX_ENVIRONMENT_BYTES = 64 * 1024;
const MAX_CREDENTIAL_SCAN_ENTRIES = 200_000;
const MAX_CREDENTIAL_SCAN_DEPTH = 64;

/** These system directories provide executable files and shared libraries only. */
const SYSTEM_DIRECTORIES = [
  "/usr/bin",
  "/usr/sbin",
  "/usr/lib",
  "/usr/lib64",
  "/usr/libexec",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/usr/local/bin",
  "/usr/local/lib",
  "/usr/local/lib64",
  "/usr/local/libexec",
] as const;

const NEVER_MOUNT_ROOTS = new Set([
  "/",
  "/home",
  "/root",
  "/Users",
  "/etc",
  "/run",
  "/var/run",
  "/var",
  "/proc",
  "/sys",
  "/dev",
  "/tmp",
  "/mnt",
  "/media",
  "/boot",
]);

const SENSITIVE_ROOT_NAMES = new Set([
  ".aws",
  ".azure",
  ".config",
  ".docker",
  ".gnupg",
  ".kube",
  ".ssh",
  ".env",
  ".envrc",
  ".git-credentials",
  ".gitconfig",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "credentials.json",
  "id_ed25519",
  "id_rsa",
  "service-account.json",
]);

const BLOCKED_ENVIRONMENT_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTH|(?:DATABASE|DB|CONNECTION)(?:_.*)?(?:URL|URI))/i;
const RESERVED_ENVIRONMENT_NAMES = new Set([
  "HOME",
  "PATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "BASH_ENV",
  "ENV",
]);
const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type DeniedMountKind = "directory" | "file";

interface DeniedMount {
  readonly path: string;
  readonly kind: DeniedMountKind;
}

interface SystemMount {
  readonly source: string;
  readonly target: string;
}

export interface BubblewrapArgumentsOptions {
  /** Host system directories, mounted read-only into the isolated root. */
  readonly systemMounts?: readonly SystemMount[];
  /** Paths to hide after allowed paths have been mounted. */
  readonly deniedMounts?: readonly DeniedMount[];
}

export interface OSCommandSandboxBrokerOptions {
  readonly bubblewrapPath?: string;
  readonly systemdRunPath?: string;
  readonly systemctlPath?: string;
  /** Hard cap on captured stdout + stderr, even if a profile asks for more. */
  readonly maxCapturedOutputBytes?: number;
  readonly maxStdinBytes?: number;
}

/**
 * Build bubblewrap arguments without invoking a shell. Only explicit profile
 * paths are mounted; the host home, environment, network, proc, and devices are
 * not inherited. `deniedMounts` are applied last so they cover allowed roots.
 */
export function buildBubblewrapArguments(
  spec: SandboxSpec,
  command: SandboxCommand,
  options: BubblewrapArgumentsOptions = {},
): string[] {
  validateSpecAndCommand(spec, command);
  if (spec.network.kind !== "none") {
    throw backendUnavailable("This backend only supports a fully disabled network.");
  }

  const systemMounts = options.systemMounts ?? [];
  const deniedMounts = options.deniedMounts ?? [];
  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-net",
  ];
  const allowedMounts = [
    ...spec.readOnlyPaths.map((source) => ({ source, writable: false })),
    ...spec.writablePaths.map((source) => ({ source, writable: true })),
  ].sort((left, right) => mountDepth(left.source) - mountDepth(right.source));
  const directories = new Set<string>();
  for (const target of [...systemMounts.map((mount) => mount.target), ...allowedMounts.map((mount) => mount.source)]) {
    let parent = path.dirname(target);
    while (parent !== "/") {
      directories.add(parent);
      parent = path.dirname(parent);
    }
  }
  for (const directory of [...directories].sort((left, right) => mountDepth(left) - mountDepth(right))) {
    args.push("--dir", directory);
  }

  for (const mount of systemMounts) {
    args.push("--ro-bind", mount.source, mount.target);
  }
  args.push(
    "--dir", "/proc",
    "--proc", "/proc",
    "--dir", "/dev",
    "--dev", "/dev",
    "--dir", "/tmp",
    "--tmpfs", "/tmp",
    "--dir", "/tmp/home",
  );
  args.push("--clearenv");
  args.push("--setenv", "HOME", "/tmp/home");
  args.push("--setenv", "TMPDIR", "/tmp");
  args.push("--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin");
  args.push("--setenv", "LANG", "C.UTF-8");
  for (const [name, value] of buildSafeEnvironment(spec, command)) {
    args.push("--setenv", name, value);
  }

  for (const mount of allowedMounts) {
    ensureMountDoesNotOverlapSystemDirectories(mount.source, systemMounts);
    args.push(mount.writable ? "--bind" : "--ro-bind", mount.source, mount.source);
  }
  for (const mount of deniedMounts) {
    const deniedPath = normalizeSandboxPath(mount.path);
    if (!allowedMounts.some((allowed) => isWithin(allowed.source, deniedPath))) {
      throw backendUnavailable("Credential masks must be beneath an explicitly mounted path.");
    }
    if (mount.kind === "directory") {
      args.push("--tmpfs", deniedPath);
    } else if (mount.kind === "file") {
      args.push("--ro-bind", "/dev/null", deniedPath);
    } else {
      throw backendUnavailable("Credential mask type is invalid.");
    }
  }

  args.push("--chdir", spec.cwd, "--", command.executable, ...command.args);
  return args;
}

/**
 * Linux OS sandbox backed by bubblewrap namespaces and a systemd user scope.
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
    const unitName = `vyper-sandbox-${randomUUID()}`;
    const systemdArgs = [
      "--user",
      "--scope",
      "--pipe",
      "--quiet",
      "--collect",
      `--unit=${unitName}`,
      `--property=MemoryMax=${spec.limits.memoryBytes}`,
      `--property=TasksMax=${spec.limits.processCount}`,
      `--property=RuntimeMaxSec=${spec.limits.wallTimeMs}ms`,
      ...(spec.limits.cpuTimeMs === undefined
        ? []
        : [`--property=LimitCPU=${spec.limits.cpuTimeMs}ms`]),
      "--",
      this.#bubblewrapPath,
      ...bubblewrapArgs,
    ];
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
              `${input.unitName}.scope`,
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

function validateSpecAndCommand(spec: SandboxSpec, command: SandboxCommand): void {
  if (!spec || typeof spec !== "object" || !command || typeof command !== "object") {
    throw backendUnavailable("Sandbox specification and command are required.");
  }
  if (spec.isolation !== "os") throw backendUnavailable("Only OS isolation is supported by this backend.");
  if (!Array.isArray(spec.readOnlyPaths) || !Array.isArray(spec.writablePaths) ||
    !Array.isArray(spec.deniedPaths) || !Array.isArray(spec.environmentAllowlist) ||
    !spec.network || typeof spec.network !== "object" || !spec.limits || typeof spec.limits !== "object") {
    throw backendUnavailable("Sandbox specification is malformed.");
  }
  for (const name of spec.environmentAllowlist) {
    if (typeof name !== "string" || !ENVIRONMENT_NAME_PATTERN.test(name) || BLOCKED_ENVIRONMENT_NAME.test(name)) {
      throw new SandboxFailure("env-violation", "Sandbox environment allowlist contains a credential-like or invalid name.");
    }
  }

  const cwd = normalizeSandboxPath(spec.cwd);
  const roots = [...spec.readOnlyPaths, ...spec.writablePaths].map(normalizeSandboxPath);
  for (const pathValue of spec.deniedPaths) normalizeSandboxPath(pathValue);
  if (!roots.some((root) => isWithin(root, cwd))) {
    throw backendUnavailable("The working directory must be inside an explicitly mounted path.");
  }
  if (new Set(roots).size !== roots.length) {
    throw backendUnavailable("Duplicate sandbox mount paths are not allowed.");
  }
  for (const writable of spec.writablePaths) {
    const normalizedWritable = normalizeSandboxPath(writable);
    if (spec.readOnlyPaths.some((readOnly) => normalizeSandboxPath(readOnly) === normalizedWritable)) {
      throw backendUnavailable("A path cannot be both read-only and writable.");
    }
  }

  if (typeof command.executable !== "string" || command.executable.length === 0 || command.executable.includes("\0")) {
    throw backendUnavailable("Sandbox executable must be a non-empty path or command name.");
  }
  if (!Array.isArray(command.args) || command.args.some((argument) => typeof argument !== "string" || argument.includes("\0"))) {
    throw backendUnavailable("Sandbox arguments must be NUL-free strings.");
  }
  const commandBytes = Buffer.byteLength(command.executable) + command.args.reduce(
    (total, argument) => total + Buffer.byteLength(argument) + 1,
    0,
  );
  if (commandBytes > MAX_COMMAND_BYTES) throw backendUnavailable("Sandbox command exceeds the argument-size limit.");
  if (command.stdin !== undefined && typeof command.stdin !== "string") {
    throw backendUnavailable("Sandbox stdin must be a string.");
  }
  if (command.environmentOverrides !== undefined &&
    (typeof command.environmentOverrides !== "object" || command.environmentOverrides === null || Array.isArray(command.environmentOverrides))) {
    throw new SandboxFailure("env-violation", "Sandbox environment overrides are malformed.");
  }

  const limits = spec.limits;
  for (const [name, limit] of Object.entries(limits)) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      throw backendUnavailable(`Sandbox resource limit '${name}' must be a positive safe integer.`);
    }
  }
  const { wallTimeMs, memoryBytes, processCount, outputBytes } = limits;
  if (wallTimeMs === undefined || memoryBytes === undefined || processCount === undefined || outputBytes === undefined ||
    wallTimeMs > 365 * 24 * 60 * 60 * 1000) {
    throw backendUnavailable("Wall-time, memory, process, and output limits are required and must be valid.");
  }

  let environmentBytes = 0;
  for (const [name, value] of Object.entries(command.environmentOverrides ?? {})) {
    if (!ENVIRONMENT_NAME_PATTERN.test(name) || typeof value !== "string" || value.includes("\0")) {
      throw new SandboxFailure("env-violation", "Sandbox environment override is malformed.");
    }
    environmentBytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (environmentBytes > MAX_ENVIRONMENT_BYTES) {
      throw new SandboxFailure("env-violation", "Sandbox environment overrides exceed the size limit.");
    }
  }
}

function buildSafeEnvironment(spec: SandboxSpec, command: SandboxCommand): readonly [string, string][] {
  const allowed = new Set(spec.environmentAllowlist);
  const values: [string, string][] = [];
  for (const [name, value] of Object.entries(command.environmentOverrides ?? {})) {
    if (BLOCKED_ENVIRONMENT_NAME.test(name)) {
      throw new SandboxFailure("env-violation", `Credential-like environment variable '${name}' is blocked.`);
    }
    if (!allowed.has(name) || RESERVED_ENVIRONMENT_NAMES.has(name)) continue;
    values.push([name, value]);
  }
  return values.sort(([left], [right]) => left.localeCompare(right));
}

function normalizeSandboxPath(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || !path.isAbsolute(value)) {
    throw backendUnavailable("Sandbox paths must be absolute, canonical POSIX paths.");
  }
  const normalized = path.normalize(value);
  if (normalized !== value || normalized === "/") {
    throw backendUnavailable("Sandbox paths must be canonical and cannot refer to the host root.");
  }
  return normalized;
}

function ensureMountDoesNotOverlapSystemDirectories(
  allowedPath: string,
  systemMounts: readonly SystemMount[],
): void {
  for (const systemMount of systemMounts) {
    if (isWithin(allowedPath, systemMount.target) || isWithin(systemMount.target, allowedPath)) {
      throw backendUnavailable("Project mounts may not overlap sandbox system directories.");
    }
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export async function discoverSensitivePaths(root: string): Promise<string[]> {
  const sensitivePaths: string[] = [];
  let scannedEntries = 0;
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_CREDENTIAL_SCAN_DEPTH) {
      throw backendUnavailable("Credential path scan exceeded its maximum directory depth.");
    }
    const handle = await opendir(directory).catch((error: unknown) => {
      throw backendUnavailable("Unable to inspect an allowed directory for credential files.", error);
    });
    try {
      for await (const entry of handle) {
        scannedEntries += 1;
        if (scannedEntries > MAX_CREDENTIAL_SCAN_ENTRIES) {
          throw backendUnavailable("Credential path scan exceeded its entry limit.");
        }
        const entryPath = hostJoin(directory, entry.name);
        if (isSensitiveName(entry.name)) {
          sensitivePaths.push(entryPath);
        } else if (entry.isDirectory()) {
          await visit(entryPath, depth + 1);
        }
      }
    } catch (error) {
      if (error instanceof SandboxFailure) throw error;
      throw backendUnavailable("Unable to inspect an allowed directory for credential files.", error);
    }
  };
  await visit(root, 0);
  return sensitivePaths;
}

function mountDepth(value: string): number {
  return value.split("/").filter(Boolean).length;
}

function isSensitiveName(value: string): boolean {
  const name = value.toLowerCase();
  return SENSITIVE_ROOT_NAMES.has(name) ||
    name.startsWith(".env.") ||
    /(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|private[-_]?key)(?:[._-]|$)/.test(name) ||
    /\.(?:pem|p12|pfx|key)$/.test(name);
}

function backendUnavailable(message: string, cause?: unknown): SandboxFailure {
  return new SandboxFailure("backend-unavailable", message, cause === undefined ? undefined : { cause });
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR");
}
