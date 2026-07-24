import { LitElement, css, html } from "lit";
import { customElement } from "lit/decorators.js";
import "./genui-page.js";

// The chrome-less /p/:token viewer the app itself serves (embed.html). Reads the
// token from the path (or ?token=) and renders the distributable <genui-page>
// element against the same-origin API. Kept as a thin wrapper so the render logic
// lives in exactly one place (genui-page.ts).
@customElement("genui-embed-page")
export class GenuiEmbedPage extends LitElement {
  static styles = css`
    :host,
    genui-page {
      display: block;
      height: 100%;
    }
  `;

  render() {
    const token =
      /\/p\/([^/?#]+)/.exec(location.pathname)?.[1] ??
      new URLSearchParams(location.search).get("token") ??
      "";
    const base = new URLSearchParams(location.search).get("base") ?? "";
    return html`<genui-page token=${token} base-url=${base}></genui-page>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "genui-embed-page": GenuiEmbedPage;
  }
}
