import { posix as path } from "node:path";
import type { SandboxCommand, SandboxSpec } from "../types/sandbox";
import { backendUnavailable } from "./failure";
import { isWithin, mountDepth, normalizeSandboxPath } from "./paths";
import { buildSafeEnvironment, validateSpecAndCommand } from "./validation";

export interface SystemMount {
  readonly source: string;
  readonly target: string;
}

export interface DeniedMount {
  readonly path: string;
  readonly kind: "directory" | "file";
}

export interface BubblewrapArgumentsOptions {
  /** Host system directories, mounted read-only into the isolated root. */
  readonly systemMounts?: readonly SystemMount[];
  /** Paths to hide after allowed paths have been mounted. */
  readonly deniedMounts?: readonly DeniedMount[];
}

export function buildSystemdRunArguments(
  spec: SandboxSpec,
  unitName: string,
  bubblewrapPath: string,
  bubblewrapArgs: readonly string[],
): string[] {
  return [
    "--user",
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
    escapeSystemdCommandArgument(bubblewrapPath),
    ...bubblewrapArgs.map(escapeSystemdCommandArgument),
  ];
}

/** systemd expands service argv; `$$` preserves a literal `$` across that boundary. */
function escapeSystemdCommandArgument(value: string): string {
  return value.replaceAll("$", () => "$$");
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
    throw backendUnavailable(
      "This backend only supports a fully disabled network.",
    );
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
  for (const target of [
    ...systemMounts.map((mount) => mount.target),
    ...allowedMounts.map((mount) => mount.source),
  ]) {
    let parent = path.dirname(target);
    while (parent !== "/") {
      directories.add(parent);
      parent = path.dirname(parent);
    }
  }
  for (const directory of [...directories].sort(
    (left, right) => mountDepth(left) - mountDepth(right),
  )) {
    args.push("--dir", directory);
  }

  for (const mount of systemMounts) {
    args.push("--ro-bind", mount.source, mount.target);
  }
  args.push(
    "--dir",
    "/proc",
    "--proc",
    "/proc",
    "--dir",
    "/dev",
    "--dev",
    "/dev",
    "--dir",
    "/tmp",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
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
    args.push(
      mount.writable ? "--bind" : "--ro-bind",
      mount.source,
      mount.source,
    );
  }
  for (const mount of deniedMounts) {
    const deniedPath = normalizeSandboxPath(mount.path);
    if (!allowedMounts.some((allowed) => isWithin(allowed.source, deniedPath))) {
      throw backendUnavailable(
        "Credential masks must be beneath an explicitly mounted path.",
      );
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

function ensureMountDoesNotOverlapSystemDirectories(
  allowedPath: string,
  systemMounts: readonly SystemMount[],
): void {
  for (const systemMount of systemMounts) {
    if (
      isWithin(allowedPath, systemMount.target) ||
      isWithin(systemMount.target, allowedPath)
    ) {
      throw backendUnavailable(
        "Project mounts may not overlap sandbox system directories.",
      );
    }
  }
}
