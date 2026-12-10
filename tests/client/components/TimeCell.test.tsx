/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { TimeCell } from "@/client/components/TimeCell";
import { MeContext } from "@/client/contexts/MeContext";

// NOTE: fazer-ai/projects#992. A table's time cell shows the relative label, and the exact time is a
// tap, a click, a keyboard focus or a hover away, as `EventTime` does: a tooltip on a span that takes
// no focus left touch and keyboard users with "yesterday" and never the time.
afterEach(() => cleanup());

const TZ = "America/Sao_Paulo";
const DAY = 24 * 60 * 60 * 1000;

function Providers({ children }: { children: React.ReactNode }) {
  return (
    <TooltipPrimitive.Provider>
      <MeContext.Provider
        value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
      >
        {children}
      </MeContext.Provider>
    </TooltipPrimitive.Provider>
  );
}

function trigger(): HTMLElement {
  return document.querySelector("[data-event-time]") as HTMLElement;
}

describe("TimeCell (#992)", () => {
  test("a click opens the exact time in the account's zone, and the trigger is named by it", async () => {
    render(
      <Providers>
        <TimeCell value="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    expect(trigger().tagName).toBe("BUTTON");
    // NOTE: 12:00 UTC is 9:00 in São Paulo: the exact time is in the accessible name, not only in a box.
    expect(trigger()).toHaveAccessibleName(/9:00/);
    await act(async () => {
      fireEvent.click(trigger());
    });
    const box = await screen.findByRole("dialog", { name: "Exact time" });
    expect(box.textContent).toContain("9:00");
  });

  test("a keyboard focus opens the exact time and Escape closes it", async () => {
    render(
      <Providers>
        <TimeCell value="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    await act(async () => {
      trigger().focus();
    });
    await screen.findByRole("dialog", { name: "Exact time" });
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    });
    expect(screen.queryByRole("dialog", { name: "Exact time" })).toBeNull();
  });

  // NOTE: Codex r1 on #1004. Radix closes a pinned box when the press outside it reaches the document,
  // so a trigger that stopped its click left the first box open under the second.
  test("opening a second cell's time closes the first", async () => {
    render(
      <Providers>
        <TimeCell value="2026-09-02T12:00:00.000Z" />
        <TimeCell value="2026-09-03T15:00:00.000Z" />
      </Providers>,
    );
    const [first, second] = [
      ...document.querySelectorAll("[data-event-time]"),
    ] as HTMLElement[];
    await act(async () => {
      fireEvent.pointerDown(first as HTMLElement, { button: 0 });
      fireEvent.click(first as HTMLElement);
    });
    await screen.findByRole("dialog", { name: "Exact time" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      fireEvent.pointerDown(second as HTMLElement, { button: 0 });
      fireEvent.click(second as HTMLElement);
    });
    const boxes = await screen.findAllByRole("dialog", { name: "Exact time" });
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.textContent).toContain("Sep 3");
  });

  test("keeps the cell's look: the text color it sits in, truncated, no button chrome", () => {
    render(
      <Providers>
        <TimeCell value="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    expect(trigger()).toHaveClass("truncate");
    expect(trigger().className).not.toMatch(/text-text-muted/);
  });

  test("a future instant (an expiry) reads in the future, not now", () => {
    render(
      <Providers>
        <TimeCell
          value={new Date(Date.now() + 3 * DAY + 60_000).toISOString()}
        />
      </Providers>,
    );
    expect(trigger().querySelector("time")?.textContent).toBe("in 3 days");
  });

  test("a missing value shows the column's empty label and nothing to open", () => {
    render(
      <Providers>
        <TimeCell value={null} empty="Never" />
      </Providers>,
    );
    expect(screen.getByText("Never")).toBeInTheDocument();
    expect(trigger()).toBeNull();
  });

  test("an invalid date reads as the placeholder instead of breaking the list", () => {
    render(
      <Providers>
        <TimeCell value={new Date("not a date")} empty="Never" />
      </Providers>,
    );
    expect(screen.getByText("-")).toBeInTheDocument();
    expect(trigger()).toBeNull();
  });
});
