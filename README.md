# vyper

To install dependencies:

```bash
bun install
```

To run interactively:

```bash
bun run index.ts
```

Type a prompt and press Enter. The conversation continues across turns; use
`/new` to start a separate chat and `/exit` to quit. Ctrl+C aborts the current
turn. `/resume` lists saved sessions in an arrow-key picker; select one and press
Enter to load and continue its conversation. `/resume <id or unique prefix>`
loads one directly.

To run a single prompt and exit:

```bash
bun run index.ts "summarize src/agent/agent.ts"
```

To continue a saved session, pass `--resume` (or `-r`) with its id or a unique
prefix, followed by an optional prompt:

```bash
bun run index.ts --resume 3f2a "now add tests"
```

Set `GOOGLE_GENERATIVE_AI_API_KEY` before running.

## Session persistence

Sessions are stored as append-only JSONL under
`~/.vyper/agent/sessions/<project-key>/` by default. The key is a stable SHA-256
hash of the resolved project path, so same-named directories in different
locations cannot share session history. Each JSONL record is a typed event with
an `id` and `parentId` link. The prompt event is flushed before the model call;
completed turns append their full message snapshot. Completed, max-steps, and
aborted turns commit the conversation they reached, preserving partial progress
on cancellation. A new CLI invocation starts a prompt-named chat unless
`--resume`, `/resume`, or `VYPER_SESSION_ID` selects an existing session.
Failed turns are retracted from active history while their events remain in the
append-only log.

The CLI sends the full restored conversation on every model call; it does not
silently drop older messages. Very long conversations can exceed the model's
context limit and then fail explicitly at the provider rather than losing
history.

- `VYPER_SESSION_ID` selects a session to resume explicitly.
- `--resume <id>` (or `-r`) selects a session for a CLI invocation; `/resume`
  opens an arrow-key picker and `/resume <id or unique prefix>` switches the
  interactive chat or TUI to a session directly.
- `VYPER_SESSION_DIR` overrides the storage directory (relative paths resolve
  from the project directory).
- `/new` and `/clear` start a separate chat file.

Library users can compose `FileEventLog`,
`SessionLog.open()`, and `ChatSession.open()` directly.

## Command sandboxing

Command execution is disabled by default in the built-in `bash` tool. To enable
it, configure a policy-compiled `SandboxSpec` and an OS sandbox broker. The
Linux backend uses bubblewrap namespaces and systemd cgroups; missing
prerequisites fail closed. macOS and Windows currently have no verified backend
and do not fall back to host execution. The broker is reusable by other
command-backed tools; in-process JavaScript tools require a worker/VM to receive
OS isolation. See [OS sandbox documentation](docs/os-sandbox.md) for setup and
security limitations.

To type check:

```bash
bun check
```

Run `bun fmt` to format the code.

This project was created using `bun init` in bun v1.4.4. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
