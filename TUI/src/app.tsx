import { useCallback, useMemo, useState } from "react";
import { useKeyboard } from "@opentui/react";
import { theme } from "./theme";
import type { TuiConfig } from "./types";
import { useChat } from "./chat/use-chat";
import { Header, StatusBar } from "./components/chrome";
import { ChatScreen } from "./screens/chat";
import { matchingCommands, parseCommand } from "./commands";
import type { TuiCommand } from "./commands";
import { sessionPickerAction } from "../../src/session/picker";

export interface AppProps {
  readonly config: TuiConfig;
  readonly onExit: () => void;
}

/**
 * Shell for all views. The chat controller lives here so a running turn keeps
 * going while the user inspects tools or the harness inventory.
 */
export function App(props: AppProps) {
  // Drafts live above the screen switch so inspecting tools never loses text.
  const [draft, setDraft] = useState("");
  const [selectedCommand, setSelectedCommand] = useState(0);
  const chat = useChat(props.config);
  const commandSuggestions = useMemo(
    () => matchingCommands(draft),
    [draft],
  );

  const executeCommand = useCallback(
    (command: TuiCommand, args: string): void => {
      if (command.action === "new") {
        void chat.startNew();
      } else if (command.action === "resume") {
        void chat.resume(args);
      } else if (!chat.busy) {
        props.onExit();
      }
      setDraft("");
    },
    [chat, props],
  );

  const submit = useCallback(
    (value: string): void => {
      const parsed = parseCommand(value);
      if (parsed !== undefined) {
        executeCommand(parsed.command, parsed.args);
        return;
      }
      void chat.send(value);
    },
    [chat, executeCommand],
  );

  useKeyboard((key) => {
    if (chat.state.resumePicker !== undefined) {
      const action = sessionPickerAction(key);
      if (action === "up") {
        key.preventDefault();
        chat.moveResumeSelection(-1);
        return;
      }
      if (action === "down") {
        key.preventDefault();
        chat.moveResumeSelection(1);
        return;
      }
      if (action === "select") {
        key.preventDefault();
        void chat.resumeSelected();
        return;
      }
      if (action === "cancel") {
        key.preventDefault();
        chat.closeResumePicker();
        return;
      }
    }

    if (commandSuggestions.length > 0 && key.name === "down") {
      key.preventDefault();
      setSelectedCommand((current) => (current + 1) % commandSuggestions.length);
      return;
    }

    if (commandSuggestions.length > 0 && key.name === "up") {
      key.preventDefault();
      setSelectedCommand((current) =>
        (current - 1 + commandSuggestions.length) % commandSuggestions.length,
      );
      return;
    }

    if (commandSuggestions.length > 0 && key.name === "tab") {
      key.preventDefault();
      const command = commandSuggestions[selectedCommand];
      if (command !== undefined) {
        setDraft(command.action === "resume" ? `${command.name} ` : command.name);
      }
      return;
    }

    if (commandSuggestions.length > 0 && key.name === "return") {
      key.preventDefault();
      const command = commandSuggestions[selectedCommand];
      if (command !== undefined) executeCommand(command, "");
      return;
    }

    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (chat.busy) {
        chat.abort();
        return;
      }
      props.onExit();
      return;
    }

    if (key.ctrl && key.name === "n") {
      key.preventDefault();
      void chat.startNew();
      return;
    }

    if (key.name === "escape" && chat.busy) {
      key.preventDefault();
      chat.abort();
    }
  });

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={theme.background}
    >
      <Header config={props.config} state={chat.state} />
      <ChatScreen
        config={props.config}
        chat={chat}
        draft={draft}
        onDraftChange={(value) => {
          setDraft(value);
          setSelectedCommand(0);
        }}
        commandSuggestions={commandSuggestions}
        selectedCommand={selectedCommand}
        onSubmit={submit}
      />
      <StatusBar state={chat.state} maxSteps={props.config.maxSteps} />
    </box>
  );
}
