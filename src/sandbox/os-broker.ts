/**
 * Public compatibility surface for the Linux bubblewrap backend.
 *
 * Implementations live in focused modules: {@link ./bubblewrap} builds
 * arguments, {@link ./credential-scan} finds paths to mask, and
 * {@link ./linux-broker} owns process execution.
 */
export {
  buildBubblewrapArguments,
  buildSystemdRunArguments,
} from "./bubblewrap";
export type { BubblewrapArgumentsOptions } from "./bubblewrap";
export { discoverSensitivePaths } from "./credential-scan";
export { createOSSandboxBroker, LinuxSandboxBroker } from "./linux-broker";
export type { OSCommandSandboxBrokerOptions } from "./linux-broker";
