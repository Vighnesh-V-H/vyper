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
turn.

To run a single prompt and exit:

```bash
bun run index.ts "summarize src/agent/agent.ts"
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
`VYPER_SESSION_ID` is set to resume one explicitly.
Failed turns are retracted from active history while their events remain in the
append-only log.

The CLI sends the full restored conversation on every model call; it does not
silently drop older messages. Very long conversations can exceed the model's
context limit and then fail explicitly at the provider rather than losing
history.

- `VYPER_SESSION_ID` selects a session to resume explicitly.
- `VYPER_SESSION_DIR` overrides the storage directory (relative paths resolve
  from the project directory).
- `/new` and `/clear` start a separate chat file.

Library users can compose `FileEventLog`,
`SessionLog.open()`, and `ChatSession.open()` directly.

## Restricted tools and human approval

Built-in file writes, edits, and deletion, plus any tool that declares an
approval prompt, stop before execution and wait for a human decision. In the TUI, press `y` and Enter to
proceed or `n` and Enter to decline; the pending action and reason appear in the
transcript. The interactive CLI asks the same question. Non-interactive CLI runs
decline approval requests, and library users without an approval provider fail
closed.

Custom tools can declare a per-call `approval(args)` prompt in `defineTool()`.
The execution engine validates the prompt and does not invoke the tool unless
the configured `AgentOptions.approvalProvider` returns `approved`.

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
