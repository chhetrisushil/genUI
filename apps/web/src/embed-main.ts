// Entry for the chrome-less public embed (embed.html). Registers the widget custom
// elements (side effect) + the embed page element. Deliberately imports NOTHING
// from state.ts / router.ts / app-shell.ts / studio dialogs — the embed must render
// with no session, no global app singletons, and no editor chrome.
import "@loomwork/ui-renderer-lit/register";
import "./embed-page.js";
