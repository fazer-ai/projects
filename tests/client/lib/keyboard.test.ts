/// <reference lib="dom" />

import { describe, expect, test } from "bun:test";
import { isEditableTarget, ownsArrowKeys } from "@/client/lib/keyboard";

function input(type: string): HTMLInputElement {
  const el = document.createElement("input");
  el.type = type;
  return el;
}

describe("isEditableTarget", () => {
  test("a checkbox, a radio and a plain button input have nothing for a letter key to type into", () => {
    // NOTE: treating every `<input>` as editable blocked a row's own shortcuts the moment its
    // completion checkbox (the row's first tab stop) had focus: `c`/`p` never reached
    // `useShortcut()` (round 17 review).
    expect(isEditableTarget(input("checkbox"))).toBe(false);
    expect(isEditableTarget(input("radio"))).toBe(false);
    expect(isEditableTarget(input("button"))).toBe(false);
    expect(isEditableTarget(input("submit"))).toBe(false);
    expect(isEditableTarget(input("reset"))).toBe(false);
    expect(isEditableTarget(input("color"))).toBe(false);
    expect(isEditableTarget(input("range"))).toBe(false);
    expect(isEditableTarget(input("file"))).toBe(false);
    expect(isEditableTarget(input("image"))).toBe(false);
  });

  test("a text-entry input stays editable", () => {
    expect(isEditableTarget(input("text"))).toBe(true);
    expect(isEditableTarget(input("email"))).toBe(true);
    expect(isEditableTarget(input("number"))).toBe(true);
    // An unrecognized/future type defaults to editable, the safer side to guess wrong on.
    expect(isEditableTarget(input("search"))).toBe(true);
  });

  test("a textarea and a select are always editable", () => {
    expect(isEditableTarget(document.createElement("textarea"))).toBe(true);
    expect(isEditableTarget(document.createElement("select"))).toBe(true);
  });

  test("a contenteditable element is editable, anything else is not", () => {
    const div = document.createElement("div");
    div.contentEditable = "true";
    expect(isEditableTarget(div)).toBe(true);
    expect(isEditableTarget(document.createElement("div"))).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

// NOTE: Codex r1 on #299. A focused control that moves with the arrows itself keeps them: the viewer's
// arrows moved to the next file from a Rendered/Source radio instead of changing it.
describe("ownsArrowKeys", () => {
  const ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

  function scroller(sizes: { x?: boolean; y?: boolean }) {
    const el = document.createElement("div");
    el.style.overflow = "auto";
    Object.defineProperty(el, "clientWidth", { value: 100 });
    Object.defineProperty(el, "clientHeight", { value: 100 });
    Object.defineProperty(el, "scrollWidth", { value: sizes.x ? 400 : 100 });
    Object.defineProperty(el, "scrollHeight", { value: sizes.y ? 400 : 100 });
    document.body.append(el);
    return el;
  }

  test("a radio, a range, anything inside a radio group or a slider, and a media element's own controls", () => {
    const group = document.createElement("div");
    group.setAttribute("role", "radiogroup");
    const inGroup = document.createElement("button");
    group.append(inGroup);
    const slider = document.createElement("div");
    slider.setAttribute("role", "slider");
    for (const key of ARROWS) {
      expect(ownsArrowKeys(input("radio"), key)).toBe(true);
      expect(ownsArrowKeys(input("range"), key)).toBe(true);
      expect(ownsArrowKeys(inGroup, key)).toBe(true);
      expect(ownsArrowKeys(slider, key)).toBe(true);
      expect(ownsArrowKeys(document.createElement("video"), key)).toBe(true);
      expect(ownsArrowKeys(document.createElement("audio"), key)).toBe(true);
    }
  });

  test("an area that scrolls on the arrow's axis keeps it, and so does a control inside it", () => {
    const wide = scroller({ x: true });
    const inside = document.createElement("button");
    wide.append(inside);
    expect(ownsArrowKeys(wide, "ArrowRight")).toBe(true);
    expect(ownsArrowKeys(inside, "ArrowLeft")).toBe(true);
    // NOTE: it does not scroll down, so Up and Down are not its own.
    expect(ownsArrowKeys(wide, "ArrowDown")).toBe(false);
    const tall = scroller({ y: true });
    expect(ownsArrowKeys(tall, "ArrowDown")).toBe(true);
    expect(ownsArrowKeys(tall, "ArrowRight")).toBe(false);
    wide.remove();
    tall.remove();
  });

  test("a plain button, a checkbox and an area with nothing to scroll leave the arrows to the shortcuts", () => {
    const flat = scroller({});
    for (const key of ARROWS) {
      expect(ownsArrowKeys(document.createElement("button"), key)).toBe(false);
      expect(ownsArrowKeys(input("checkbox"), key)).toBe(false);
      expect(ownsArrowKeys(flat, key)).toBe(false);
    }
    expect(ownsArrowKeys(document.createElement("button"), "n")).toBe(false);
    flat.remove();
  });

  // NOTE: mutation round on 0d47b78e: every kind the rule names is pinned, and so are its edges.
  test("every widget whose keyboard model is the arrows keeps them, from itself or a control inside it", () => {
    for (const role of [
      "radio",
      "spinbutton",
      "scrollbar",
      "tablist",
      "tab",
      "listbox",
      "menu",
      "menubar",
      "tree",
      "treegrid",
      "grid",
    ]) {
      const widget = document.createElement("div");
      widget.setAttribute("role", role);
      const inside = document.createElement("span");
      widget.append(inside);
      expect([role, ownsArrowKeys(widget, "ArrowRight")]).toEqual([role, true]);
      expect([role, ownsArrowKeys(inside, "ArrowLeft")]).toEqual([role, true]);
    }
  });

  test("only arrows: a letter pressed in a radio group or a scrolling area is still a shortcut's", () => {
    const group = document.createElement("div");
    group.setAttribute("role", "radiogroup");
    const wide = scroller({ x: true, y: true });
    for (const key of ["n", "c", "/", "Enter", " "]) {
      expect(ownsArrowKeys(input("radio"), key)).toBe(false);
      expect(ownsArrowKeys(group, key)).toBe(false);
      expect(ownsArrowKeys(document.createElement("video"), key)).toBe(false);
      expect(ownsArrowKeys(wide, key)).toBe(false);
    }
    wide.remove();
  });

  test("content wider than a box that does not scroll, a scroller around the dialog and the page itself are not the control's", () => {
    const clipped = scroller({ x: true });
    clipped.style.overflow = "hidden";
    expect(ownsArrowKeys(clipped, "ArrowRight")).toBe(false);
    clipped.style.overflow = "visible";
    expect(ownsArrowKeys(clipped, "ArrowRight")).toBe(false);
    clipped.remove();
    // NOTE: the page behind a dialog scrolls sideways; a button in the dialog is not inside it.
    const behind = scroller({ x: true });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.append(button);
    behind.append(dialog);
    expect(ownsArrowKeys(button, "ArrowRight")).toBe(false);
    behind.remove();
    // NOTE: the page's own scroller is not a control: the shortcuts keep their arrows on it.
    const body = document.body;
    const original = {
      overflow: body.style.overflow,
    };
    body.style.overflow = "auto";
    Object.defineProperty(body, "scrollWidth", {
      value: 5000,
      configurable: true,
    });
    Object.defineProperty(body, "clientWidth", {
      value: 100,
      configurable: true,
    });
    const loose = document.createElement("button");
    body.append(loose);
    expect(ownsArrowKeys(loose, "ArrowRight")).toBe(false);
    expect(ownsArrowKeys(body, "ArrowRight")).toBe(false);
    loose.remove();
    body.style.overflow = original.overflow;
    delete (body as unknown as Record<string, unknown>).scrollWidth;
    delete (body as unknown as Record<string, unknown>).clientWidth;
  });
});
