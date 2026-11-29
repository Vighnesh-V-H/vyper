import { describe, expect, test } from "bun:test";
import {
  parseCliInvocation,
  parseResumeQuery,
} from "../src/cli";

describe("parseCliInvocation", () => {
  test("keeps an ordinary prompt intact", () => {
    expect(parseCliInvocation(["fix", "the", "bug"])).toEqual({
      prompt: "fix the bug",
    });
  });

  test("accepts --resume and -r before an optional prompt", () => {
    expect(parseCliInvocation(["--resume", "session-1", "continue"])).toEqual({
      resumeSessionId: "session-1",
      prompt: "continue",
    });
    expect(parseCliInvocation(["-r", " session-2 "])).toEqual({
      resumeSessionId: "session-2",
      prompt: "",
    });
  });

  test("requires a session id for --resume", () => {
    expect(() => parseCliInvocation(["--resume"])).toThrow(/requires a session id/);
    expect(() => parseCliInvocation(["--resume", "  "])).toThrow(
      /requires a session id/,
    );
  });

  test("treats flags after the first prompt as prompt text", () => {
    expect(parseCliInvocation(["explain", "--resume"])).toEqual({
      prompt: "explain --resume",
    });
  });
});

describe("parseResumeQuery", () => {
  test("parses the command with and without arguments", () => {
    expect(parseResumeQuery("/resume")).toBe("");
    expect(parseResumeQuery("  /RESUME  alpha beta  ")).toBe("alpha beta");
  });

  test("ignores prompts and other commands", () => {
    expect(parseResumeQuery("/resume-me later")).toBeUndefined();
    expect(parseResumeQuery("resume this")).toBeUndefined();
    expect(parseResumeQuery("/new")).toBeUndefined();
  });
});
