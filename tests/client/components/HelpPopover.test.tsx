/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { HelpPopover } from "@/client/components/HelpPopover";
import { Tooltip } from "@/client/components/Tooltip";

// NOTE: comfortably past Popover's CLOSE_DELAY_MS (140), the gap the pointer is
// given to reach the box before it goes away.
const CLOSE_WAIT_MS = 400;

const HELP = "Why this exists, when it applies, what it costs.";

function renderHelp(content: string = HELP) {
  return render(<HelpPopover content={content} label="History ceiling" />);
}

// NOTE: no i18n instance here on purpose. `HelpPopover` COMPOSES its accessible
// name instead of interpolating it, so the `t` react-i18next hands out without a
// provider (and the stub some test files install and leak) both return the
// default string, which is what these assertions want.
describe("HelpPopover", () => {
  afterEach(() => cleanup());

  // A <button> is labelable, so inside a <label> it becomes the labelled control
  // and steals the field's name. The span with role="button" is the fix, and a
  // test that only asks for the role would pass either element.
  test("the trigger is a span with role=button, not a <button>", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    expect(trigger.tagName).toBe("SPAN");
    expect(trigger.getAttribute("tabindex")).toBe("0");
  });

  test("the trigger and the box share one composed name", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    expect(trigger.getAttribute("aria-label")).toBe(
      "Show help: History ceiling",
    );
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog").getAttribute("aria-label")).toBe(
      "Show help: History ceiling",
    );
  });

  // Asserted through a click reaching rendered text, not through a prop: a
  // popover renders into a portal only once open, so before the click the help
  // is nowhere in the document.
  test("a click reveals the help and reports the state", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    expect(screen.queryByText(HELP)).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(screen.getByText(HELP)).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  // A span emits no click for Enter or Space, so the keyboard route is wired by
  // hand and would silently vanish with the element swap.
  test("Enter opens it, Escape dismisses it", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(screen.getByText(HELP)).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    expect(screen.queryByText(HELP)).toBeNull();
  });

  // The reason this is a Popover and not a Tooltip: a tap has to open it. A tap
  // also emits pointerenter, which must NOT open the box on its own or the click
  // that follows toggles it shut again.
  test("a touch pointerenter does nothing; the tap's click opens it", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    fireEvent.pointerEnter(trigger, { pointerType: "touch" });
    expect(screen.queryByText(HELP)).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByText(HELP)).toBeTruthy();
  });

  test("a mouse hover opens it and leaving closes it after the delay", async () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByText(HELP)).toBeTruthy();
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    await act(
      () => new Promise((resolve) => setTimeout(resolve, CLOSE_WAIT_MS)),
    );
    expect(screen.queryByText(HELP)).toBeNull();
  });

  // Escape means dismiss, and it used to mean the opposite here: the branch that
  // lets a click PIN a hover-opened box took Escape too, and left it on screen.
  test("Escape dismisses a popover that hover opened", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByText(HELP)).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    expect(screen.queryByText(HELP)).toBeNull();
  });

  // Radix would otherwise focus the box's container and trap Tab inside prose
  // with nothing tabbable in it. Focus stays where it was.
  test("opening does not move focus into the box", () => {
    renderHelp();
    const trigger = screen.getByRole("button");
    act(() => trigger.focus());
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.activeElement).toBe(trigger);
  });

  // Blank lines in the catalogue string become paragraphs, so no markup has to
  // live in a translation file.
  test("a blank line in the content becomes a paragraph break", () => {
    renderHelp("What it is.\n\nWhat it does.\n\nThe caveat.");
    fireEvent.click(screen.getByRole("button"));
    const paragraphs = screen.getByRole("dialog").querySelectorAll("p");
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[2]?.textContent).toBe("The caveat.");
  });
});

describe("Tooltip", () => {
  // The `?` fallback is gone on purpose: a tooltip with no child is a help
  // affordance no phone can open. This pins the API at the type level; the
  // element is created, never rendered.
  test("requires a child to label", () => {
    const element = (
      // @ts-expect-error children is required: help behind a `?` is HelpPopover
      <Tooltip content="A label" />
    );
    expect(element).toBeTruthy();
  });
});
