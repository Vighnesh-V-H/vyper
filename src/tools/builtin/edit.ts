import type { JsonObjectSchema, JsonSchemaValue } from "../../types/json-schema";
import {
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolExecutionError,
  ToolInputError,
} from "../../errors";
import {
  optionalBoolean,
  readArguments,
  requiredString,
  requiredToolPath,
} from "../arguments";
import { defineTool } from "../define-tool";
import {
  MAX_TOOL_FILE_BYTES,
  readTextFile,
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
    oldString: {
      type: "string",
      description: "Exact text to replace",
    },
    newString: {
      type: "string",
      description: "Replacement text; may be empty",
    },
    replaceAll: {
      type: "boolean",
      description: "Replace every occurrence instead of requiring a unique match",
    },
  },
  required: ["path", "oldString", "newString"],
  additionalProperties: false,
} as const satisfies JsonObjectSchema;

type EditArgs = JsonSchemaValue<typeof parameters>;

function parse(input: unknown): EditArgs {
  const value = readArguments(input);
  const oldString = requiredString(
    value,
    "oldString",
    ERROR_MESSAGES.tools.oldStringMustBeString,
  );
  if (oldString.length === 0) {
    throw new ToolInputError(ERROR_MESSAGES.tools.oldStringMustBeNonEmptyString);
  }
  const newString = requiredString(
    value,
    "newString",
    ERROR_MESSAGES.tools.newStringMustBeString,
  );
  if (oldString === newString) {
    throw new ToolInputError(ERROR_MESSAGES.tools.editNoChange);
  }
  if (Buffer.byteLength(newString, "utf8") > MAX_TOOL_FILE_BYTES) {
    throw new ToolInputError(
      ERROR_MESSAGES.tools.editedFileExceedsMaxBytes(MAX_TOOL_FILE_BYTES),
    );
  }
  return {
    path: requiredToolPath(
      value,
      "path",
      ERROR_MESSAGES.tools.pathMustBeNonEmptyString,
    ),
    oldString,
    newString,
    replaceAll: optionalBoolean(
      value,
      "replaceAll",
      ERROR_MESSAGES.tools.replaceAllMustBeBoolean,
    ),
  };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

function replaceOnce(text: string, oldString: string, newString: string): string {
  const index = text.indexOf(oldString);
  return `${text.slice(0, index)}${newString}${text.slice(index + oldString.length)}`;
}

export const edit = defineTool({
  name: "edit",
  description: `Replace exact text in an existing file inside the working directory.\nWHEN TO USE: Making a targeted change to an existing file after reading it; renaming an identifier; updating a specific block of text.\nWHEN NOT TO USE: Creating files or replacing entire file contents (use write); editing outside the working directory; editing credential or other sensitive configuration paths.\nARGUMENTS:\n- path (string, required): File path relative to the working directory.\n- oldString (string, required): Exact text to replace. It must be non-empty and unique in the file unless replaceAll is true.\n- newString (string, required): Replacement text; may be empty to delete the matched text.\n- replaceAll (boolean, optional): Replace every occurrence; defaults to false and then a non-unique oldString is an error.\nMatching is literal and case-sensitive. Files are capped at 2 MB.`,
  parameters,
  parse,
  approval: ({ path }) => ({
    display: `Edit file ${JSON.stringify(path)}`,
    reason: "Editing a file changes the working tree and cannot be undone automatically.",
  }),
  async execute({ path, oldString, newString, replaceAll = false }, { cwd, signal }) {
    if (signal.aborted) throw new ToolCancelledError();
    const resolved = await resolveWritablePath(cwd, path, { mustExist: true });

    return withFileLock(resolved.path, async () => {
      const file = await readTextFile(
        resolved.path,
        signal,
        MAX_TOOL_FILE_BYTES,
      );
      if (file.truncated) {
        throw new ToolExecutionError(
          ERROR_MESSAGES.tools.fileExceedsMaxBytes(MAX_TOOL_FILE_BYTES),
        );
      }

      const occurrences = countOccurrences(file.content, oldString);
      if (occurrences === 0) {
        throw new ToolExecutionError(ERROR_MESSAGES.tools.editOldStringNotFound);
      }
      if (occurrences > 1 && !replaceAll) {
        throw new ToolExecutionError(
          ERROR_MESSAGES.tools.editOldStringNotUnique(occurrences),
        );
      }

      const replacements = replaceAll ? occurrences : 1;
      const contentBytes = Buffer.byteLength(file.content, "utf8");
      const oldBytes = Buffer.byteLength(oldString, "utf8");
      const newBytes = Buffer.byteLength(newString, "utf8");
      const expectedBytes =
        contentBytes + replacements * (newBytes - oldBytes);
      if (expectedBytes > MAX_TOOL_FILE_BYTES) {
        throw new ToolExecutionError(
          ERROR_MESSAGES.tools.editedFileExceedsMaxBytes(MAX_TOOL_FILE_BYTES),
        );
      }

      const updated = replaceAll
        ? file.content.split(oldString).join(newString)
        : replaceOnce(file.content, oldString, newString);
      const bytes = Buffer.byteLength(updated, "utf8");
      if (bytes > MAX_TOOL_FILE_BYTES) {
        throw new ToolExecutionError(
          ERROR_MESSAGES.tools.editedFileExceedsMaxBytes(MAX_TOOL_FILE_BYTES),
        );
      }

      await writeTextFile(resolved.path, updated, signal);
      return { path, replacements, bytes };
    });
  },
  render: (_args, result) =>
    `Edited file ${JSON.stringify(result.path)} (${result.replacements} replacement${result.replacements === 1 ? "" : "s"}, ${result.bytes} bytes)`,
});
