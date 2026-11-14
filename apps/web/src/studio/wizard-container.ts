import { t } from "@genui/i18n/browser";
import { RendererRegistry } from "@loomwork/blueprint-runtime";
import type {
  DomContainerProps,
  DomContainerRegistry,
  DomContainerRenderer,
} from "@loomwork/ui-renderer-lit/dom";

// ── genUI's `wizard` view on loom-ui's container seam (gap G2) ───────────────
// The chrome the old canvas grid's renderWizard drew — a progress row, "Step n of m", Back/Next —
// for a container whose Layout role is "wizard" (the server's WIZARD_ROLE, Part B). loom-ui's adapter
// owns the children (mount, reconcile, order, subscriptions); this renderer only mounts chrome
// around `body` and decides which child is shown, by `hidden` (G2 design Q3: out of the tree and
// the tab order). Hidden steps stay subscribed; they hydrate lazily through the canvas's
// IntersectionObserver the first time they are shown, exactly as before. The current step lives
// in this closure, so it survives a recompose that keeps the container (loom-ui keys containers
// by ordinal + type + role).

export const WIZARD_ROLE = "wizard";

export const wizardContainer: DomContainerRenderer = (host, initial) => {
  let props: DomContainerProps = initial;
  let step = 0;
  const progress = document.createElement("div");
  progress.className = "wizard-progress";
  const dots = document.createElement("span");
  dots.className = "wdots";
  dots.setAttribute("aria-hidden", "true");
  const count = document.createElement("span");
  count.className = "wcount";
  count.setAttribute("aria-live", "polite");
  count.tabIndex = -1; // a focus target of last resort (see `render`)
  progress.append(dots, count);
  const nav = document.createElement("div");
  nav.className = "wizard-nav";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "ghost";
  back.textContent = t("Back");
  const next = document.createElement("button");
  next.type = "button";
  next.textContent = t("Next");
  nav.append(back, next);
  host.insertBefore(progress, props.body);
  host.append(nav);

  const render = (): void => {
    const n = props.children.length;
    step = Math.max(0, Math.min(step, n - 1));
    const active = document.activeElement;
    props.children.forEach((c, i) => {
      c.element.hidden = i !== step;
    });
    dots.replaceChildren(
      ...props.children.map((_, i) => {
        const d = document.createElement("span");
        d.className = `wstep${i === step ? " on" : ""}${i < step ? " done" : ""}`;
        return d;
      })
    );
    count.textContent =
      n === 0 ? t("No steps.") : t("Step {step} of {total}", { step: step + 1, total: n });
    back.disabled = step === 0;
    next.hidden = step >= n - 1;
    // The adapter never blurs, and a browser drops focus from a button that becomes disabled or
    // hidden: put it on the other button, or on the step count when neither can take it.
    const lostStep =
      active instanceof HTMLElement &&
      props.children.some((c) => c.element.hidden && c.element.contains(active));
    const lostButton = (active === back && back.disabled) || (active === next && next.hidden);
    if (lostStep || lostButton) {
      const target = !next.hidden && active !== next ? next : !back.disabled ? back : null;
      (target ?? count).focus();
    }
  };
  back.addEventListener("click", () => {
    step -= 1;
    render();
  });
  next.addEventListener("click", () => {
    step += 1;
    render();
  });
  render();
  return {
    update(p) {
      // Stay on the same step when others are inserted or removed around it; clamp if it went away.
      const current = props.children[step]?.element;
      props = p;
      const at = p.children.findIndex((c) => c.element === current);
      if (at >= 0) step = at;
      render();
    },
    dispose() {
      progress.remove();
      nav.remove();
      for (const c of props.children) c.element.hidden = false;
    },
  };
};

/** genUI's container renderers, by Layout role — `DomRenderOptions.containers`. */
export function genuiContainers(): DomContainerRegistry {
  const reg = new RendererRegistry<DomContainerRenderer>();
  reg.register(WIZARD_ROLE, wizardContainer);
  return reg;
}
