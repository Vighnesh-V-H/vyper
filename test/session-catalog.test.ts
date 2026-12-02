import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileEventLog } from "../src/event-log/file";
import {
  listSessions,
  resolveSessionId,
  sessionExists,
} from "../src/session/catalog";
import { SessionEventCodec } from "../src/session/codec";
import { SessionLog } from "../src/session/log";
import { AgentStatus } from "../src/types/agent";
import { asSessionId, asTurnId } from "../src/types/ids";
import type { Message } from "../src/types/message";
import type { SessionEvent } from "../src/types/session";
import { SessionEventType } from "../src/types/session";

async function withDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vyper-catalog-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function createSession(
  directory: string,
  id: string,
  prompt: string,
  answer: string,
  now = Date.now(),
): Promise<void> {
  const codec = new SessionEventCodec();
  const session = await SessionLog.open({
    log: new FileEventLog<SessionEvent>({ directory, codec }),
    codec,
    sessionId: asSessionId(id),
    model: "test-model",
    cwd: "/work",
    now: () => now,
  });
  const turnId = asTurnId(`turn-${id}`);
  const messages: Message[] = [
    { role: "user", content: prompt },
    { role: "assistant", content: answer },
  ];
  try {
    await session.append({
      type: SessionEventType.TurnStarted,
      turnId,
      prompt,
    });
    await session.finishTurn(turnId, {
      status: AgentStatus.Completed,
      messages,
    });
    await session.flush();
  } finally {
    await session.close();
  }
}

function fileNameFor(id: string): string {
  return `${encodeURIComponent(id)}.jsonl`;
}

describe("session catalog", () => {
  test("lists saved sessions newest first with committed metadata", async () => {
    await withDirectory(async (directory) => {
      await createSession(directory, "first-session", "first prompt", "one", 1_000);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await createSession(
        directory,
        "second-session",
        "second prompt",
        "two",
        2_000,
      );

      const sessions = await listSessions({ directory });
      expect(sessions.map((session) => String(session.sessionId))).toEqual([
        "second-session",
        "first-session",
      ]);
      expect(sessions[0]).toMatchObject({
        sessionId: "second-session",
        model: "test-model",
        cwd: "/work",
        messageCount: 2,
        lastPrompt: "second prompt",
      });
      expect(sessions[0]?.createdAt).toBe(2_000);
      expect(sessions[0]?.updatedAt).toBeGreaterThanOrEqual(
        sessions[1]?.updatedAt ?? 0,
      );
    });
  });

  test("reads a missing directory as empty without creating anything", async () => {
    await withDirectory(async (directory) => {
      const missing = join(directory, "does-not-exist");
      expect(await listSessions({ directory: missing })).toEqual([]);
    });
  });

  test("listing is read-only and skips empty or malformed logs", async () => {
    await withDirectory(async (directory) => {
      await writeFile(join(directory, fileNameFor("empty")), "");
      await writeFile(join(directory, fileNameFor("broken")), "not json\n");

      const invalid: string[] = [];
      const sessions = await listSessions({
        directory,
        onInvalid: (sessionId) => invalid.push(sessionId),
      });

      expect(sessions).toEqual([]);
      expect(invalid).toEqual(["broken"]);
      expect((await readdir(directory)).sort()).toEqual([
        fileNameFor("broken"),
        fileNameFor("empty"),
      ]);
    });
  });

  test("round-trips session ids that need file-name encoding", async () => {
    await withDirectory(async (directory) => {
      const id = "Fix Café: add tests!";
      await createSession(directory, id, "café", "done");

      const sessions = await listSessions({ directory });
      expect(sessions.map((session) => String(session.sessionId))).toEqual([id]);
      expect(await sessionExists({ directory, sessionId: asSessionId(id) })).toBe(
        true,
      );
    });
  });

  test("does not treat a missing or empty session as existing", async () => {
    await withDirectory(async (directory) => {
      expect(
        await sessionExists({
          directory,
          sessionId: asSessionId("missing"),
        }),
      ).toBe(false);

      await writeFile(join(directory, fileNameFor("empty")), "");
      expect(
        await sessionExists({ directory, sessionId: asSessionId("empty") }),
      ).toBe(false);
    });
  });

  test("resolves exact ids and unique prefixes", async () => {
    await withDirectory(async (directory) => {
      await createSession(directory, "alpha-one", "one", "answer");
      await createSession(directory, "alpha-two", "two", "answer");
      await createSession(directory, "beta", "three", "answer");

      expect(
        await resolveSessionId({ directory, query: "alpha-one" }),
      ).toBe(asSessionId("alpha-one"));
      expect(await resolveSessionId({ directory, query: "alpha-o" })).toBe(
        asSessionId("alpha-one"),
      );
      expect(await resolveSessionId({ directory, query: " bet " })).toBe(
        asSessionId("beta"),
      );
    });
  });

  test("reports ambiguous, missing, and blank queries", async () => {
    await withDirectory(async (directory) => {
      await createSession(directory, "alpha-one", "one", "answer");
      await createSession(directory, "alpha-two", "two", "answer");

      await expect(
        resolveSessionId({ directory, query: "alpha" }),
      ).rejects.toThrow(/ambiguous/);
      await expect(
        resolveSessionId({ directory, query: "nope" }),
      ).rejects.toThrow(/No saved session matches "nope"/);
      await expect(
        resolveSessionId({ directory, query: "   " }),
      ).rejects.toThrow(/required/);
    });
  });
});
