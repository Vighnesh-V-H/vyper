import { createToolRegistry, builtinTools } from "../../src/tools/discovery";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_INSTRUCTIONS,
  DEFAULT_STEPS,
} from "../../src/app-defaults";
import { clockTool } from "../../src/tools/builtin/clock";
import { resolveProviderConfiguration } from "../../src/providers/config";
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
  const provider = resolveProviderConfiguration(process.env);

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
    provider: provider.provider,
    model: provider.model,
    apiKey: provider.apiKey,
    apiKeyVariable: provider.apiKeyVariable,
    instructions: INSTRUCTIONS,
    maxSteps: DEFAULT_STEPS,
    toolConcurrency: 1,
    contextWindow: resolveContextWindow(
      process.env.VYPER_CONTEXT_WINDOW,
      provider.provider,
    ),
    sessionDirectory: resolveSessionDirectory(
      process.cwd(),
      process.env.VYPER_SESSION_DIR,
    ),
    tools: registry,
    toolSummaries: registry.list().map(summarize),
    runtime: `Bun ${Bun.version}`,
  };
}
