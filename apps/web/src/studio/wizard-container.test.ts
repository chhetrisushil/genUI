import { describe, expect, it } from "vitest";
import { WIZARD_ROLE, genuiContainers, wizardContainer } from "./wizard-container.js";

/** What loom-ui's adapter hands a container renderer: `host` holds `body`, whose children it owns. */
function mount(n: number) {
  const host = document.createElement("div");
  const body = document.createElement("div");
  host.append(body);
  document.body.append(host);
  const children = Array.from({ length: n }, (_, i) => {
    const element = document.createElement("div");
    element.dataset.widgetId = `s${i}`;
    body.append(element);
    return { element, node: { id: `s${i}`, kind: "Note", props: {} } as never };
  });
  const layout = { type: "flex", direction: "column", role: WIZARD_ROLE, children: [] } as never;
  return { host, body, children, layout };
}
const shown = (cs: { element: HTMLElement }[]) =>
  cs.filter((c) => !c.element.hidden).map((c) => c.element.dataset.widgetId);
const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;

describe("the wizard container renderer", () => {
  it("shows one step at a time and pages with Back/Next", () => {
    const { host, body, children, layout } = mount(3);
    wizardContainer(host, { layout, body, children });
    expect(shown(children)).toEqual(["s0"]);
    expect(host.querySelector(".wcount")?.textContent).toBe("Step 1 of 3");
    expect(button(host, "Back").disabled).toBe(true);
    button(host, "Next").click();
    expect(shown(children)).toEqual(["s1"]);
    button(host, "Next").click();
    expect(shown(children)).toEqual(["s2"]);
    expect(button(host, "Next").hidden).toBe(true);
    button(host, "Back").click();
    expect(shown(children)).toEqual(["s1"]);
    // chrome sits around body; the adapter's children never move
    expect([...body.children].map((c) => (c as HTMLElement).dataset.widgetId)).toEqual([
      "s0",
      "s1",
      "s2",
    ]);
  });

  it("stays on the same step when a step is inserted before it, and clamps when its step goes away", () => {
    const { host, body, children, layout } = mount(3);
    const handle = wizardContainer(host, { layout, body, children });
    button(host, "Next").click(); // on s1
    const inserted = {
      element: document.createElement("div"),
      node: { id: "new", kind: "Note", props: {} } as never,
    };
    inserted.element.dataset.widgetId = "new";
    const four = [children[0], inserted, children[1], children[2]];
    handle.update({ layout, body, children: four });
    expect(shown(four)).toEqual(["s1"]);
    expect(host.querySelector(".wcount")?.textContent).toBe("Step 3 of 4");
    handle.update({ layout, body, children: [children[0]] }); // s1 went away
    expect(shown([children[0]])).toEqual(["s0"]);
    expect(host.querySelector(".wcount")?.textContent).toBe("Step 1 of 1");
  });

  it("moves focus off a step it hides, and dispose restores every child", () => {
    const { host, body, children, layout } = mount(3);
    const input = document.createElement("input");
    children[0].element.append(input);
    const handle = wizardContainer(host, { layout, body, children });
    input.focus();
    button(host, "Next").click(); // s0, holding focus, is hidden
    expect(document.activeElement).toBe(button(host, "Next"));
    handle.dispose();
    expect(children.every((c) => !c.element.hidden)).toBe(true);
    expect(host.querySelector(".wizard-nav")).toBeNull();
  });

  it("moves focus to Next when Back (focused) becomes disabled at the first step", () => {
    const { host, body, children, layout } = mount(3);
    wizardContainer(host, { layout, body, children });
    button(host, "Next").click(); // on s1: Back is enabled
    button(host, "Back").focus();
    expect(document.activeElement).toBe(button(host, "Back"));
    button(host, "Back").click(); // s0: Back disables
    expect(button(host, "Back").disabled).toBe(true);
    expect(document.activeElement).toBe(button(host, "Next"));
  });

  it("moves focus to Back when Next (focused) is hidden at the last step", () => {
    const { host, body, children, layout } = mount(3);
    wizardContainer(host, { layout, body, children });
    button(host, "Next").click();
    button(host, "Next").focus();
    button(host, "Next").click(); // s2: Next hides
    expect(button(host, "Next").hidden).toBe(true);
    expect(document.activeElement).toBe(button(host, "Back"));
  });

  it("falls back to the step count when neither button can take focus", () => {
    const { host, body, children, layout } = mount(2);
    const handle = wizardContainer(host, { layout, body, children });
    button(host, "Next").focus();
    handle.update({ layout, body, children: [children[0]] }); // one step: Back disabled, Next hidden
    expect(button(host, "Back").disabled && button(host, "Next").hidden).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".wcount"));
  });

  it("is registered under the wizard role", () => {
    expect(genuiContainers().get(WIZARD_ROLE)).toBe(wizardContainer);
  });
});
