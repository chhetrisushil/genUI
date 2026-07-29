import { css } from "lit";

/** Shared visual language for the authoring app — reused across components. */
export const tokens = css`
  :host {
    --gx-bg: #0e1116;
    --gx-panel: #161b22;
    --gx-panel-2: #1c2128;
    --gx-border: #30363d;
    --gx-text: #e6edf3;
    --gx-text-dim: #8b949e;
    --gx-accent: #6366f1;
    --gx-accent-soft: rgba(99, 102, 241, 0.15);
    --gx-green: #3fb950;
    --gx-amber: #d29922;
    --gx-red: #f85149;
    --gx-radius: 10px;
  }
  button {
    font: inherit;
    color: var(--gx-text);
    background: var(--gx-panel-2);
    border: 1px solid var(--gx-border);
    border-radius: 6px;
    padding: 5px 10px;
    cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--gx-accent); }
  button:disabled { opacity: 0.5; cursor: default; }
  button.primary { background: var(--gx-accent); border-color: var(--gx-accent); }
  button.primary:hover:not(:disabled) { filter: brightness(1.1); }
  input, select {
    font: inherit;
    color: var(--gx-text);
    background: var(--gx-bg);
    border: 1px solid var(--gx-border);
    border-radius: 6px;
    padding: 5px 8px;
  }
  .muted { color: var(--gx-text-dim); }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .card {
    background: var(--gx-panel);
    border: 1px solid var(--gx-border);
    border-radius: var(--gx-radius);
  }
  h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--gx-text-dim); font-weight: 600; }
`;

/** A short content-address for display, keeping the type prefix: v_abcd…1234,
 * r_abcd…1234. Prefix-agnostic so version and report hashes both read cleanly. */
export function shortHash(hash: string): string {
  return hash.length <= 12 ? hash : `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}
