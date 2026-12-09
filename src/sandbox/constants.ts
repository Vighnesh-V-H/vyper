export const DEFAULT_BWRAP_PATH = "/usr/bin/bwrap";
export const DEFAULT_SYSTEMD_RUN_PATH = "/usr/bin/systemd-run";
export const DEFAULT_SYSTEMCTL_PATH = "/usr/bin/systemctl";
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;
export const MAX_TIMER_DELAY_MS = 2_147_000_000;
export const MAX_COMMAND_BYTES = 128 * 1024;
export const MAX_ENVIRONMENT_BYTES = 64 * 1024;
export const MAX_CREDENTIAL_SCAN_ENTRIES = 200_000;
export const MAX_CREDENTIAL_SCAN_DEPTH = 64;

/** These system directories provide executable files and shared libraries only. */
export const SYSTEM_DIRECTORIES = [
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

export const NEVER_MOUNT_ROOTS = new Set([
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

export const BLOCKED_ENVIRONMENT_NAME =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTH|(?:DATABASE|DB|CONNECTION)(?:_.*)?(?:URL|URI))/i;

export const RESERVED_ENVIRONMENT_NAMES = new Set([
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

export const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
