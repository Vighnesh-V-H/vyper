import { describe, expect, test } from "bun:test";
import {
  selectionWindow,
  sessionPickerAction,
} from "../src/session/picker";

describe("selectionWindow", () => {
  test("shows every item when the list fits", () => {
    expect(selectionWindow(3, 1, 10)).toEqual({ start: 0, end: 3 });
    expect(selectionWindow(0, 0, 10)).toEqual({ start: 0, end: 0 });
    expect(selectionWindow(3, 0, 0)).toEqual({ start: 0, end: 0 });
  });

  test("centers the selection and clamps at both ends", () => {
    expect(selectionWindow(20, 0, 5)).toEqual({ start: 0, end: 5 });
    expect(selectionWindow(20, 10, 5)).toEqual({ start: 8, end: 13 });
    expect(selectionWindow(20, 19, 5)).toEqual({ start: 15, end: 20 });
  });

  test("tolerates out-of-range selections", () => {
    expect(selectionWindow(5, -2, 3)).toEqual({ start: 0, end: 3 });
    expect(selectionWindow(5, 99, 3)).toEqual({ start: 2, end: 5 });
    expect(selectionWindow(5, 2, 100)).toEqual({ start: 0, end: 5 });
  });
});

describe("sessionPickerAction", () => {
  test("maps arrows, vim keys, enter, and cancel keys", () => {
    expect(sessionPickerAction({ name: "up" })).toBe("up");
    expect(sessionPickerAction({ name: "k" })).toBe("up");
    expect(sessionPickerAction({ name: "down" })).toBe("down");
    expect(sessionPickerAction({ name: "j" })).toBe("down");
    expect(sessionPickerAction({ name: "return" })).toBe("select");
    expect(sessionPickerAction({ name: "enter" })).toBe("select");
    expect(sessionPickerAction({ name: "escape" })).toBe("cancel");
    expect(sessionPickerAction({ name: "q" })).toBe("cancel");
    expect(sessionPickerAction({ name: "c", ctrl: true })).toBe("cancel");
  });

  test("ignores unrelated keys", () => {
    expect(sessionPickerAction({ name: "a" })).toBe("ignore");
    expect(sessionPickerAction({ name: "c" })).toBe("ignore");
    expect(sessionPickerAction({})).toBe("ignore");
  });
});
