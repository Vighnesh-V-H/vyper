import { createToolRegistry, builtinTools } from "../../src/tools/discovery";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_INSTRUCTIONS,
  DEFAULT_MODEL,
  DEFAULT_STEPS,
  PROVIDER_API_KEY_VARIABLE,
} from "../../src/app-defaults";
import { clockTool } from "../../src/tools/builtin/clock";
import {
  resolveContextWindow,
  resolveSessionDirectory,
} from "../../src/cli";
import type { ToolDefinition } from "../../src/types/tools";
import { preview } from "./format";
import type { ToolSummary, TuiConfig } from "./types";

const BUILTIN_NAMES = new Set(builtinTools.map((tool) => tool.name));

export const INSTRUCTIONS = DEFAULT_INSTRUCTIONS;

function summarize(tool: ToolDefinition): ToolSummary {
  return {
    name: tool.name,
    description: preview(tool.description, 280),
    kind: BUILTIN_NAMES.has(tool.name) ? "builtin" : "app",
  };
}

/**
 * Composition root for the TUI. Provider keys stay optional so the interface
 * can still document and inspect the harness without network access.
 */
export function loadTuiConfig(): TuiConfig {
  const registry = createToolRegistry({ tools: [clockTool] });
  const apiKey = process.env[PROVIDER_API_KEY_VARIABLE]?.trim();
  const configuredModel = process.env.GEMINI_MODEL?.trim();

  const cwd = process.cwd();
  const branchResult = spawnSync("git", ["branch", "--show-current"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });

  return {
    cwd,
    branch:
      branchResult.status === 0 && branchResult.stdout.trim().length > 0
        ? branchResult.stdout.trim()
        : "detached",
    model:
      configuredModel === undefined || configuredModel.length === 0
        ? DEFAULT_MODEL
        : configuredModel,
    apiKey: apiKey === undefined || apiKey.length === 0 ? undefined : apiKey,
    instructions: INSTRUCTIONS,
    maxSteps: DEFAULT_STEPS,
    toolConcurrency: 1,
    contextWindow: resolveContextWindow(process.env.VYPER_CONTEXT_WINDOW),
    sessionDirectory: resolveSessionDirectory(
      process.cwd(),
      process.env.VYPER_SESSION_DIR,
    ),
    tools: registry,
    toolSummaries: registry.list().map(summarize),
    runtime: `Bun ${Bun.version}`,
  };
}
