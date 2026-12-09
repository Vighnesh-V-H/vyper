import type { JsonObjectSchema, JsonSchemaValue } from "../../types/json-schema";
import { ERROR_MESSAGES, ToolInputError } from "../../errors";
import { requiredNonBlankString, readArguments } from "../arguments";
import { defineTool } from "../define-tool";
import { deleteWorkingFile } from "../file-access";

const parameters = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "File path relative to the working directory",
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const satisfies JsonObjectSchema;

type DeleteArgs = JsonSchemaValue<typeof parameters>;
const MAX_DELETE_PATH_LENGTH = 500;

function parse(input: unknown): DeleteArgs {
  const value = readArguments(input);
  const path = requiredNonBlankString(
    value,
    "path",
    ERROR_MESSAGES.tools.pathMustBeNonEmptyString,
  );
  if (path.length > MAX_DELETE_PATH_LENGTH) {
    throw new ToolInputError(ERROR_MESSAGES.tools.pathTooLong(MAX_DELETE_PATH_LENGTH));
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new ToolInputError(ERROR_MESSAGES.tools.pathContainsControlCharacters);
  }
  return { path };
}

export const deleteFile = defineTool({
  name: "delete",
  description: `Delete one regular file inside the working directory. Every deletion requires explicit human approval before it can run. Symbolic links, directories, absolute paths, and paths outside the working directory are refused.\nWHEN TO USE: Removing a file only after the user has asked for its deletion.\nWHEN NOT TO USE: Removing directories, symbolic links, or files outside the working directory.\nARGUMENTS:\n- path (string, required): File path relative to the working directory.`,
  parameters,
  parse,
  approval: ({ path }) => ({
    display: `Delete file ${JSON.stringify(path)}`,
    reason: "File deletion is destructive and cannot be undone.",
  }),
  async execute({ path }, { cwd, signal }) {
    await deleteWorkingFile(cwd, path, signal);
    return `Deleted file ${JSON.stringify(path)}`;
  },
  render: (_args, result) => result,
});
