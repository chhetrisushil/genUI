// Central keymap + help registry. One source of truth for the HelpOverlay and the
// input handlers, so the cheatsheet can never drift from behaviour.

export interface KeyHelp {
  keys: string;
  desc: string;
}

export interface KeySection {
  title: string;
  keys: KeyHelp[];
}

export const KEYMAP: KeySection[] = [
  {
    title: "Global",
    keys: [
      { keys: "?", desc: "toggle this help" },
      { keys: "q / Ctrl-C", desc: "quit" },
      { keys: "Esc", desc: "close overlay / back to canvas" },
    ],
  },
  {
    title: "Mouse",
    keys: [
      { keys: "click widget", desc: "focus it (click chat/history to switch pane)" },
      { keys: "scroll wheel", desc: "move focus · pick checkpoint (in history)" },
    ],
  },
  {
    title: "Canvas — preview",
    keys: [
      { keys: "← → ↑ ↓", desc: "move focus between widgets" },
      { keys: "Tab / ⇧Tab", desc: "focus next / previous" },
      { keys: "Enter", desc: "refine the focused widget (opens chat)" },
      { keys: "e", desc: "toggle edit mode" },
      { keys: "t", desc: "cycle time range" },
      { keys: "h", desc: "toggle history" },
      { keys: "c", desc: "open chat" },
      { keys: "r", desc: "re-hydrate all widgets" },
      { keys: "b", desc: "back to dashboard list" },
      { keys: "u", desc: "switch user" },
    ],
  },
  {
    title: "Canvas — edit mode",
    keys: [
      { keys: "← → ↑ ↓", desc: "move focused widget" },
      { keys: "⇧ + ← → ↑ ↓", desc: "resize focused widget" },
      { keys: "x / Del", desc: "remove focused widget" },
      { keys: "p", desc: "cycle hydration priority" },
    ],
  },
  {
    title: "Table widget (focused)",
    keys: [
      { keys: "j / k", desc: "scroll rows down / up" },
      { keys: "PgDn / PgUp", desc: "scroll a page" },
    ],
  },
  {
    title: "Chat",
    keys: [
      { keys: "type + Enter", desc: "send a refine instruction" },
      { keys: "Esc", desc: "back to canvas" },
    ],
  },
  {
    title: "History",
    keys: [
      { keys: "↑ ↓", desc: "select a checkpoint" },
      { keys: "Enter", desc: "preview it (read-only)" },
      { keys: "R", desc: "restore selected" },
      { keys: "F", desc: "fork from selected" },
      { keys: "Esc", desc: "back to latest" },
    ],
  },
];
