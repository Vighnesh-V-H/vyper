/**
 * Default age after which a lock or guard whose owner cannot be checked is
 * abandoned. Override per instance with `staleLockMs`; raise it on NFS/FUSE,
 * where mtimes lag and clocks differ between hosts.
 */
export const DEFAULT_STALE_LOCK_MS = 60_000;

/** Owner-only permissions: event payloads may be sensitive. */
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;
