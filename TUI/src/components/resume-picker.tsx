import { useTerminalDimensions } from "@opentui/react";
import { selectionWindow } from "../../../src/session/picker";
import type { ResumePickerState } from "../chat/state";
import { formatTimestamp, preview } from "../format";
import { theme } from "../theme";

export interface ResumePickerProps {
  readonly picker: ResumePickerState;
}

/**
 * Replaces the composer while `/resume` has no argument. Arrow keys move the
 * highlight; enter loads the selected session and escape returns to the chat.
 */
export function ResumePicker(props: ResumePickerProps) {
  const { height } = useTerminalDimensions();
  const sessions = props.picker.sessions;
  // Keep the transcript visible: the picker never takes more than half the
  // terminal, and the window follows the selected row.
  const capacity = Math.max(1, Math.min(12, Math.floor(height / 2) - 2));
  const window = selectionWindow(sessions.length, props.picker.selected, capacity);

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      border={["top"]}
      borderColor={theme.border}
      backgroundColor={theme.surfaceRaised}
      paddingLeft={1}
      paddingRight={1}
    >
      <text wrapMode="none">
        <span fg={theme.accent}>
          <b>RESUME SESSION</b>
        </span>
        <span fg={theme.textDim}>
          {"  "}↑/↓ select · enter resume · esc cancel
        </span>
      </text>

      {sessions.length === 0 ? (
        <text fg={theme.textDim} wrapMode="none">
          No saved sessions yet. Press esc to go back.
        </text>
      ) : (
        sessions.slice(window.start, window.end).map((session, offset) => {
          const index = window.start + offset;
          const active = index === props.picker.selected;
          const prompt =
            session.lastPrompt === undefined
              ? ""
              : ` · ${preview(session.lastPrompt, 48)}`;
          return (
            <box
              key={session.sessionId}
              backgroundColor={active ? theme.border : theme.surfaceRaised}
            >
              <text
                fg={active ? theme.text : theme.textMuted}
                wrapMode="none"
              >
                {active ? "❯ " : "  "}
                <b>{session.sessionId}</b>
                <span fg={theme.textDim}>
                  {"  "}
                  {session.messageCount} msg · {formatTimestamp(session.updatedAt)}
                  {prompt}
                </span>
              </text>
            </box>
          );
        })
      )}

      {window.start > 0 || window.end < sessions.length ? (
        <text fg={theme.textDim} wrapMode="none">
          {props.picker.selected + 1} of {sessions.length}
        </text>
      ) : null}
    </box>
  );
}
