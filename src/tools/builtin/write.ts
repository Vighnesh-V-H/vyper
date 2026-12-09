import type { JsonObjectSchema, JsonSchemaValue } from "../../types/json-schema";
import {
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolInputError,
} from "../../errors";
import {
  readArguments,
  requiredString,
  requiredToolPath,
} from "../arguments";
import { defineTool } from "../define-tool";
import {
  MAX_TOOL_FILE_BYTES,
  resolveWritablePath,
  withFileLock,
  writeTextFile,
} from "../file-access";

const parameters = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "File path relative to the working directory",
    },
    content: {
      type: "string",
      description: "Complete text content to write",
    },
  },
  required: ["path", "content"],
  additionalProperties: false,
} as const satisfies JsonObjectSchema;

type WriteArgs = JsonSchemaValue<typeof parameters>;

function parse(input: unknown): WriteArgs {
  const value = readArguments(input);
  const content = requiredString(
    value,
    "content",
    ERROR_MESSAGES.tools.contentMustBeString,
  );
  if (Buffer.byteLength(content, "utf8") > MAX_TOOL_FILE_BYTES) {
    throw new ToolInputError(
      ERROR_MESSAGES.tools.contentExceedsMaxBytes(MAX_TOOL_FILE_BYTES),
    );
  }
  return {
    path: requiredToolPath(
      value,
      "path",
      ERROR_MESSAGES.tools.pathMustBeNonEmptyString,
    ),
    content,
  };
}

export const write = defineTool({
  name: "write",
  description: `Create or overwrite a text file inside the working directory.\nWHEN TO USE: Creating a new file, or replacing the entire contents of an existing file. Prefer edit for small, targeted changes to an existing file.\nWHEN NOT TO USE: Making a partial change to an existing file (use edit); writing outside the working directory; writing credential or other sensitive configuration paths.\nARGUMENTS:\n- path (string, required): File path relative to the working directory. The parent directory must already exist.\n- content (string, required): Complete file content; may be empty. Existing content is replaced atomically. Files are capped at 2 MB.`,
  parameters,
  parse,
  approval: ({ path, content }) => ({
    display: `Write file ${JSON.stringify(path)} (${Buffer.byteLength(content, "utf8")} bytes)`,
    reason: "Writing a file changes the working tree and may overwrite existing content.",
  }),
  async execute({ path, content }, { cwd, signal }) {
    if (signal.aborted) throw new ToolCancelledError();
    const resolved = await resolveWritablePath(cwd, path);
    const bytes = await withFileLock(
      resolved.path,
      () => writeTextFile(resolved.path, content, signal),
    );
    return { path, bytes, created: !resolved.exists };
  },
  render: (_args, result) =>
    `${result.created ? "Created" : "Wrote"} file ${JSON.stringify(result.path)} (${result.bytes} bytes)`,
});
