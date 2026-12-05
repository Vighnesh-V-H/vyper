import { ERROR_MESSAGES, ToolRegistrationError } from "../errors";
import { createModelTools } from "../tools/model-tools";
import { validateToolDefinition } from "../tools/validation";
import type { ModelTool } from "../types/model";
import type { ToolCatalog, ToolDefinition } from "../types/tools";

export interface ToolSnapshot {
  readonly catalog: ToolCatalog;
  readonly modelTools: ModelTool[];
}

/** Validate and freeze the catalog for one run. */
export function snapshotTools(catalog: ToolCatalog): ToolSnapshot {
  const tools = new Map<string, ToolDefinition>();
  for (const tool of catalog.list()) {
    validateToolDefinition(tool);
    if (tools.has(tool.name)) {
      throw new ToolRegistrationError(
        ERROR_MESSAGES.agent.duplicateTool(tool.name),
      );
    }
    tools.set(tool.name, tool);
  }

  return {
    catalog: {
      get: (name) => tools.get(name),
      list: () => [...tools.values()],
    },
    modelTools: createModelTools(tools.values()),
  };
}
