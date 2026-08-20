// Central keymap + help registry. One source of truth for the HelpOverlay and the
// input handlers, so the cheatsheet can never drift from behaviour.
//
// Descriptions are built by a function rather than a module constant: t() has to run
// after the locale is resolved. The key names themselves stay literal — they are
// what the user physically presses.
import { t } from "./i18n.js";

export interface KeyHelp {
  keys: string;
  desc: string;
}

export interface KeySection {
  title: string;
  keys: KeyHelp[];
}

export const keymap = (): KeySection[] => [
  {
    title: t("Global"),
    keys: [
      { keys: "?", desc: t("toggle this help") },
      { keys: "q / Ctrl-C", desc: t("quit") },
      { keys: "Esc", desc: t("close overlay / back to canvas") },
    ],
  },
  {
    title: t("Mouse"),
    keys: [
      { keys: "click widget", desc: t("focus it (click chat/history to switch pane)") },
      { keys: "scroll wheel", desc: t("move focus · pick checkpoint (in history)") },
    ],
  },
  {
    title: t("Canvas — preview"),
    keys: [
      { keys: "← → ↑ ↓", desc: t("move focus between widgets") },
      { keys: "Tab / ⇧Tab", desc: t("focus next / previous") },
      { keys: "Enter", desc: t("refine the focused widget (opens chat)") },
      { keys: "e", desc: t("toggle edit mode") },
      { keys: "t", desc: t("cycle time range") },
      { keys: "h", desc: t("toggle history") },
      { keys: "c", desc: t("open chat") },
      { keys: "r", desc: t("re-hydrate all widgets") },
      { keys: "b", desc: t("back to dashboard list") },
      { keys: "u", desc: t("switch user") },
    ],
  },
  {
    title: t("Canvas — edit mode"),
    keys: [
      { keys: "← → ↑ ↓", desc: t("move focused widget") },
      { keys: "⇧ + ← → ↑ ↓", desc: t("resize focused widget") },
      { keys: "x / Del", desc: t("remove focused widget") },
      { keys: "p", desc: t("cycle hydration priority") },
    ],
  },
  {
    title: t("Table widget (focused)"),
    keys: [
      { keys: "j / k", desc: t("scroll rows down / up") },
      { keys: "PgDn / PgUp", desc: t("scroll a page") },
    ],
  },
  {
    title: t("Chat"),
    keys: [
      { keys: "type + Enter", desc: t("send a refine instruction") },
      { keys: "Esc", desc: t("back to canvas") },
    ],
  },
  {
    title: t("History"),
    keys: [
      { keys: "↑ ↓", desc: t("select a checkpoint") },
      { keys: "Enter", desc: t("preview it (read-only)") },
      { keys: "R", desc: t("restore selected") },
      { keys: "F", desc: t("fork from selected") },
      { keys: "Esc", desc: t("back to latest") },
    ],
  },
];
