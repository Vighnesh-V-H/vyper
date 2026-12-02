import { useCallback, useEffect, useReducer, useRef } from "react";
import type { ChatSession } from "../../../src/session/chat";
import {
  listSessions as listSessionSummaries,
  resolveSessionId,
} from "../../../src/session/catalog";
import type { SessionSummary } from "../../../src/session/catalog";
import type { SessionId } from "../../../src/types/ids";
import type { TuiConfig } from "../types";
import {
  describeError,
  openChatSession,
  resumeChatSession,
  type OpenChatResult,
} from "./session";
import {
  chatReducer,
  createInitialChatState,
  type ChatState,
} from "./state";

export type ChatOpener = typeof openChatSession;
export type ChatResumer = typeof resumeChatSession;
export type SessionLister = (
  directory: string,
) => Promise<readonly SessionSummary[]>;
export type SessionResolver = (query: string) => Promise<SessionId>;

/** Injectable session discovery/opening seams for tests and alternate apps. */
export interface ChatDependencies {
  readonly resumeChat?: ChatResumer;
  readonly listSessions?: SessionLister;
  readonly resolveSession?: SessionResolver;
}

export interface ChatController {
  readonly state: ChatState;
  readonly busy: boolean;
  send(text: string): Promise<void>;
  abort(): void;
  startNew(): Promise<void>;
  /** List saved sessions for an empty query, or load one by id/unique prefix. */
  resume(query: string): Promise<void>;
  /** Move the arrow-key highlight in the session picker. */
  moveResumeSelection(delta: number): void;
  closeResumePicker(): void;
  /** Load the highlighted session from the picker. */
  resumeSelected(): Promise<void>;
}

/**
 * Owns the live ChatSession and maps its event stream into transcript state.
 * The hook is deliberately thin: process rules live in the reducer, persistence
 * lives in the harness, and this file only handles lifecycle.
 */
export function useChat(
  config: TuiConfig,
  openChat: ChatOpener = openChatSession,
  dependencies: ChatDependencies = {},
): ChatController {
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    createInitialChatState,
  );
  const chatRef = useRef<ChatSession | undefined>(undefined);
  const busyRef = useRef(false);
  /** True only while a ChatSession is being opened or resumed. */
  const openingRef = useRef(false);
  /** A user abort arrived before a session existed to abort directly. */
  const cancelRef = useRef(false);

  const resumeChat = dependencies.resumeChat ?? resumeChatSession;
  const listSessions =
    dependencies.listSessions ??
    ((directory: string) => listSessionSummaries({ directory }));
  const resolveSession =
    dependencies.resolveSession ??
    ((query: string) =>
      resolveSessionId({ directory: config.sessionDirectory, query }));

  useEffect(() => {
    return () => {
      const chat = chatRef.current;
      chatRef.current = undefined;
      if (chat === undefined) return;
      chat.abort();
      void chat.close().catch(() => {
        // The process is leaving; a busy turn may reject close.
      });
    };
  }, []);

  const send = useCallback(
    async (raw: string): Promise<void> => {
      const prompt = raw.trim();
      if (prompt.length === 0 || busyRef.current) return;

      busyRef.current = true;
      cancelRef.current = false;
      dispatch({ type: "prompt", text: prompt });

      try {
        if (config.apiKey === undefined) {
          dispatch({
            type: "failed",
            message:
              "GOOGLE_GENERATIVE_AI_API_KEY is not set. Add it to .env and restart.",
          });
          return;
        }

        let chat = chatRef.current;
        if (chat === undefined) {
          openingRef.current = true;
          let opened: OpenChatResult;
          try {
            opened = await openChat({
              config,
              firstPrompt: prompt,
              onEvent: (event) => dispatch({ type: "agent-event", event }),
            });
          } finally {
            openingRef.current = false;
          }
          chat = opened.chat;
          chatRef.current = chat;
          dispatch({ type: "session-opened", sessionId: opened.sessionId });
        }

        // An abort requested while opening must not fall through into the
        // provider. The session stays open for the next prompt.
        if (cancelRef.current) {
          dispatch({ type: "cancelled" });
          return;
        }

        const result = await chat.ask(prompt);
        dispatch({ type: "finished", result });
      } catch (error) {
        if (cancelRef.current) {
          dispatch({ type: "cancelled" });
        } else {
          dispatch({ type: "failed", message: describeError(error) });
        }
      } finally {
        cancelRef.current = false;
        busyRef.current = false;
      }
    },
    [config, openChat],
  );

  const abort = useCallback((): void => {
    if (openingRef.current) {
      cancelRef.current = true;
      return;
    }
    chatRef.current?.abort();
  }, []);

  const startNew = useCallback(async (): Promise<void> => {
    if (busyRef.current) return;
    // Hold the send gate while the old log closes, so a prompt submitted in
    // between cannot be wiped by the reset below.
    busyRef.current = true;
    try {
      const chat = chatRef.current;
      chatRef.current = undefined;
      if (chat !== undefined) {
        await chat.close().catch(() => {
          // Closing a session must not block starting a fresh one.
        });
      }
      dispatch({ type: "reset" });
    } finally {
      busyRef.current = false;
    }
  }, []);

  const resume = useCallback(
    async (raw: string): Promise<void> => {
      if (busyRef.current) return;
      const query = raw.trim();
      busyRef.current = true;
      cancelRef.current = false;

      try {
        if (query.length === 0) {
          const sessions = await listSessions(config.sessionDirectory);
          dispatch({ type: "sessions-listed", sessions });
          return;
        }

        if (config.apiKey === undefined) {
          dispatch({
            type: "failed",
            message:
              "GOOGLE_GENERATIVE_AI_API_KEY is not set. Add it to .env and restart.",
          });
          return;
        }

        dispatch({ type: "resume-started" });
        openingRef.current = true;
        try {
          const sessionId = await resolveSession(query);
          if (cancelRef.current) {
            dispatch({ type: "cancelled" });
            return;
          }

          const current = chatRef.current;
          if (current?.sessionId === sessionId) {
            dispatch({ type: "resume-current", sessionId });
            return;
          }

          const opened = await resumeChat({
            config,
            sessionId,
            onEvent: (event) => dispatch({ type: "agent-event", event }),
          });
          if (cancelRef.current) {
            await opened.chat.close().catch(() => {
              // The cancel is the useful outcome.
            });
            dispatch({ type: "cancelled" });
            return;
          }

          chatRef.current = opened.chat;
          if (current !== undefined) {
            await current.close().catch(() => {
              // The resumed session is already usable; cleanup is secondary.
            });
          }
          dispatch({
            type: "resumed",
            sessionId: opened.sessionId,
            messages: opened.chat.messages,
          });
        } finally {
          openingRef.current = false;
        }
      } catch (error) {
        if (cancelRef.current) {
          dispatch({ type: "cancelled" });
        } else {
          dispatch({ type: "failed", message: describeError(error) });
        }
      } finally {
        cancelRef.current = false;
        busyRef.current = false;
      }
    },
    [config, listSessions, resolveSession, resumeChat],
  );

  const moveResumeSelection = useCallback((delta: number): void => {
    dispatch({ type: "resume-selection", delta });
  }, []);

  const closeResumePicker = useCallback((): void => {
    dispatch({ type: "resume-picker-closed" });
  }, []);

  const resumeSelected = useCallback(async (): Promise<void> => {
    const picker = state.resumePicker;
    if (picker === undefined) return;
    const session = picker.sessions[picker.selected];
    if (session === undefined) return;
    await resume(session.sessionId);
  }, [resume, state.resumePicker]);

  return {
    state,
    busy: state.phase === "running",
    send,
    abort,
    startNew,
    resume,
    moveResumeSelection,
    closeResumePicker,
    resumeSelected,
  };
}
