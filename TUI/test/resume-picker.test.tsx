import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { ResumePicker } from "../src/components/resume-picker";
import type { ResumePickerState } from "../src/chat/state";
import { asSessionId } from "../../src/types/ids";

const picker: ResumePickerState = {
  selected: 1,
  sessions: [
    {
      sessionId: asSessionId("first-session"),
      createdAt: 1,
      updatedAt: 2,
      model: "test-model",
      cwd: "/work",
      messageCount: 2,
      lastPrompt: "first prompt",
    },
    {
      sessionId: asSessionId("second-session"),
      createdAt: 1,
      updatedAt: 3,
      model: "test-model",
      cwd: "/work",
      messageCount: 4,
      lastPrompt: "second prompt",
    },
  ],
};

describe("ResumePicker", () => {
  test("renders every session and marks the highlighted one", async () => {
    const setup = await testRender(<ResumePicker picker={picker} />, {
      width: 100,
      height: 24,
    });
    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("RESUME SESSION");
      expect(frame).toContain("first-session");
      expect(frame).toContain("second-session");
      expect(frame).toContain("❯ second-session");
      expect(frame).toContain("first prompt");
      expect(frame).toContain("second prompt");
    } finally {
      setup.renderer.destroy();
    }
  });

  test("explains how to leave an empty picker", async () => {
    const setup = await testRender(
      <ResumePicker picker={{ sessions: [], selected: 0 }} />,
      { width: 80, height: 16 },
    );
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("No saved sessions yet");
    } finally {
      setup.renderer.destroy();
    }
  });
});
