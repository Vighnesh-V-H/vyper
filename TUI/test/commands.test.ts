import { describe, expect, test } from "bun:test";
import { COMMANDS, matchingCommands, parseCommand } from "../src/commands";

describe("slash commands", () => {
  test("lists every registered command for a slash prefix", () => {
    expect(matchingCommands("/").map((command) => command.name)).toEqual(
      COMMANDS.map((command) => command.name),
    );
  });

  test("filters commands by the current token", () => {
    expect(matchingCommands("/cl").map((command) => command.name)).toEqual([
      "/clear",
    ]);
    expect(matchingCommands("/quit ")).toEqual([]);
  });

  test("does not show suggestions for normal prompts or unknown commands", () => {
    expect(matchingCommands("explain this")).toEqual([]);
    expect(matchingCommands("/unknown")).toEqual([]);
  });
});

describe("parseCommand", () => {
  test("parses a known command and its arguments", () => {
    expect(parseCommand("/resume")).toMatchObject({
      command: { name: "/resume", action: "resume" },
      args: "",
    });
    expect(parseCommand("  /RESUME  alpha beta  ")).toMatchObject({
      command: { name: "/resume", action: "resume" },
      args: "alpha beta",
    });
    expect(parseCommand("/new")).toMatchObject({
      command: { name: "/new", action: "new" },
      args: "",
    });
  });

  test("leaves prompts and unknown commands for the agent", () => {
    expect(parseCommand("resume this")).toBeUndefined();
    expect(parseCommand("/resume-me later")).toBeUndefined();
    expect(parseCommand("/unknown arg")).toBeUndefined();
    expect(parseCommand("   ")).toBeUndefined();
  });
});
