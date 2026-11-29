/** Visible slice of a keyboard-driven list. */
export interface SelectionWindow {
  readonly start: number;
  /** Exclusive index of the last visible item. */
  readonly end: number;
}

export type SessionPickerAction =
  | "up"
  | "down"
  | "select"
  | "cancel"
  | "ignore";

export interface SessionPickerKey {
  readonly name?: string;
  readonly ctrl?: boolean;
}

/**
 * Map terminal keypresses to picker actions. Kept pure so the CLI and TUI
 * share the same arrow/enter/escape behavior and it can be tested without a
 * real terminal.
 */
export function sessionPickerAction(
  key: SessionPickerKey,
): SessionPickerAction {
  if (key.ctrl === true && key.name === "c") return "cancel";
  switch (key.name) {
    case "up":
    case "k":
      return "up";
    case "down":
    case "j":
      return "down";
    case "return":
    case "enter":
      return "select";
    case "escape":
    case "q":
      return "cancel";
    default:
      return "ignore";
  }
}

/**
 * Center the selected item in a bounded window while keeping the window inside
 * the list. Used by the CLI and TUI session pickers so arrow navigation stays
 * visible even when there are more saved sessions than rows.
 */
export function selectionWindow(
  total: number,
  selected: number,
  capacity: number,
): SelectionWindow {
  if (total <= 0 || capacity <= 0) return { start: 0, end: 0 };

  const size = Math.min(capacity, total);
  const bounded = Math.min(Math.max(Math.trunc(selected), 0), total - 1);
  const start = Math.max(
    0,
    Math.min(bounded - Math.floor(size / 2), total - size),
  );
  return { start, end: start + size };
}
