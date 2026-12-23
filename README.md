# vyper

![Vyper TUI screenshot](docs/assets/tui-screenshot.svg)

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

Choose a provider with `VYPER_PROVIDER=gemini|anthropic|openai` (defaults to
`gemini`) and set its key: `GOOGLE_GENERATIVE_AI_API_KEY`, `ANTHROPIC_API_KEY`,
or `OPENAI_API_KEY`. `VYPER_MODEL` overrides the selected provider's default
model; `GEMINI_MODEL` remains supported for Gemini.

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

If a process stops between `TurnStarted` and `TurnFinished`, reopening the
session reconstructs the recorded model responses and tool results. Tool calls
that never recorded a result become explicit interrupted-tool errors, then the
partial turn is committed as aborted. The next prompt continues from that
checkpoint instead of discarding the turn. Set
`ChatSession.open({ recoverInterruptedTurns: false })` to retract it instead.

## Context management

The CLI and TUI use `CompactingContext`. When the conversation approaches the
model window, the oldest turns are folded into a running summary while recent
turns stay verbatim. Oversized history is summarized in sequential, bounded
chunks so no part of it is silently truncated before the model sees it. If a
generated summary is still too large, it is summarized again rather than
sliced; the run fails explicitly if it cannot be compressed within the budget.
Compaction keeps assistant/tool pairs intact and fails explicitly if even the
summary cannot fit. This replaces the earlier choice between silently dropping
old turns (`WindowedContext`) and eventually overflowing the provider with full
history.

- `VYPER_CONTEXT_WINDOW` overrides the model context window (default 1,048,576
  tokens for Gemini and 128,000 for Anthropic/OpenAI).
- `FullHistoryContext` and `WindowedContext` remain available as library
  strategies.
- A run still has a configurable `maxSteps` safety limit. The harness is not a
  durable background-job scheduler; recovery resumes the last recorded turn
  boundary, not a tool that was mid-execution.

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
