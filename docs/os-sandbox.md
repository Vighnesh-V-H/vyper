# OS command sandbox

The command sandbox is a process boundary, not a command allowlist. A
`SandboxBroker` receives an executable and argv separately and applies an OS
policy before starting it. It never invokes a shell implicitly. The same broker
can be injected into `SandboxExecutor` or used by any command-backed tool via
`defineSandboxedCommandTool`.

## Linux backend

`createOSSandboxBroker()` selects the verified Linux backend, which requires:

- `bubblewrap` (`bwrap`) at `/usr/bin/bwrap`
- an active systemd user manager and `systemd-run` at `/usr/bin/systemd-run`
- user namespaces and the systemd memory/task cgroup controllers

If these are unavailable, execution fails closed. The backend uses private user,
PID, IPC, UTS, and network namespaces; only read-only system executable/library
directories and paths explicitly listed in the compiled spec are mounted. The
network namespace is disconnected. Host `HOME`, `/etc`, `/run`, `/proc`, `/sys`,
`/dev`, and host temporary files are not passed through. A fresh `HOME` and
`TMPDIR` are created inside the sandbox. Host environment variables are not
inherited; only non-credential overrides present in the spec allowlist can be
passed. Memory, task, and wall-time limits are set on the systemd scope; wall time is
also watched by the broker, and combined stdout/stderr capture is bounded.

The backend scans allowed directory trees and masks common credential stores
(including `.env*`, `.ssh`, `.aws`, `.config`, `.docker`, `.git`, `.netrc`, and
package-manager credential files) at any depth. The scan is bounded to 200,000
entries and 64 directory levels; unreadable or larger trees fail closed. The
in-process `read` and `grep` tools also refuse common credential-path names.
These are defense in depth, not a secret scanner: secrets can have arbitrary
names or exist inside an explicitly mounted file tree. A profile must put every
sensitive path in `deniedPaths`; do not mount a home directory or broad host
root. Files explicitly mounted by the profile are otherwise readable/writable
according to the mount mode.

Proxy networking and VM isolation are not implemented by this backend and are
rejected. macOS and Windows currently have no verified backend and fail closed;
there is no fallback to host command execution.

## Configuring command tools

Compile a `SandboxSpec` from trusted application policy and canonical paths,
then provide it to a command tool. Do not build specs directly from model input.

```ts
const broker = createOSSandboxBroker();
const sandboxedBash = createBashTool({
  broker,
  createSpec: (context, argv) => compilePolicyForCommand(context.cwd, argv),
});
```

The built-in exported `bash` tool is disabled unless configured this way. Use
`defineSandboxedCommandTool` for other subprocess-backed tools; its `plan`
callback returns a command plus a policy-compiled spec. A tool that executes
arbitrary JavaScript in the harness process cannot be made OS-isolated by
wrapping its function. Such a tool must be moved to a worker process/VM and
exposed as a command, or treated as trusted in-process code.

The lower-level policy orchestrator can use the same OS backend:

```ts
const sandbox = new SandboxExecutor({
  // normalizer, policyStore, policyEngine, profiles, approvals, compiler, ...
  broker: createOSSandboxBroker(),
});
```

Keep the policy compiler, profile files, audit sink, and approval provider
outside all writable sandbox mounts. An OS backend enforces the compiled spec;
it does not decide which paths the application should authorize.
