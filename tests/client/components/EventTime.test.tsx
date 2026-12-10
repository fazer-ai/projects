/// <reference lib="dom" />

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useRef } from "react";
import { MemoryRouter } from "react-router";
import { EventTime } from "@/client/components/EventTime";
import { Modal, useModalController } from "@/client/components/Modal";
import { NotificationItem } from "@/client/components/notifications/NotificationItem";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import { advanceNowForTests } from "@/client/hooks/useNow";
import { eventTimeLabel, RELATIVE_LIMIT_MS } from "@/client/lib/eventTime";
import type { Notification } from "@/client/lib/notifications";

// NOTE: fazer-ai/projects#384. When an event happened reads the same everywhere a list of events shows
// it: relative up to seven days and the short date after, kept current on an open page, with the exact
// time a hover, a keyboard focus, a click or a tap away, in the account's zone.
afterEach(() => cleanup());

const TZ = "America/Sao_Paulo";
const MINUTE = 60_000;

function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
          >
            {children}
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

describe("eventTimeLabel (#384)", () => {
  const now = Date.parse("2026-10-14T15:00:00.000Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  test("relative up to seven days, the short date from then on", () => {
    expect(eventTimeLabel(ago(5 * MINUTE), "en", TZ, now)).toBe(
      "5 minutes ago",
    );
    expect(eventTimeLabel(ago(3 * 24 * 60 * MINUTE), "en", TZ, now)).toBe(
      "3 days ago",
    );
    const old = eventTimeLabel(
      ago(RELATIVE_LIMIT_MS + 4 * 60 * MINUTE),
      "en",
      TZ,
      now,
    );
    expect(old).not.toMatch(/ago/);
    expect(old).toMatch(/7/);
  });
});

describe("EventTime (#384)", () => {
  test("keeps the instant on <time dateTime>, and a click shows the exact time in the account's zone", async () => {
    render(
      <Providers>
        <EventTime at="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    const trigger = document.querySelector("[data-event-time]") as HTMLElement;
    expect(trigger.querySelector("time")).toHaveAttribute(
      "datetime",
      "2026-09-02T12:00:00.000Z",
    );
    expect(trigger.tagName).toBe("BUTTON");
    await act(async () => {
      fireEvent.click(trigger);
    });
    const box = await screen.findByRole("dialog", { name: "Exact time" });
    expect(box.textContent).toContain("9:00");
  });

  test("a keyboard focus shows the exact time, and leaving closes it", async () => {
    render(
      <Providers>
        <EventTime at="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    const trigger = document.querySelector("[data-event-time]") as HTMLElement;
    await act(async () => {
      trigger.focus();
    });
    expect(
      await screen.findByRole("dialog", { name: "Exact time" }),
    ).toBeInTheDocument();
    await act(async () => {
      trigger.blur();
    });
    expect(screen.queryByRole("dialog", { name: "Exact time" })).toBeNull();
  });

  test("a box a click opened stays open when the trigger loses focus", async () => {
    render(
      <Providers>
        <EventTime at="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    const trigger = document.querySelector("[data-event-time]") as HTMLElement;
    await act(async () => {
      fireEvent.click(trigger);
    });
    await screen.findByRole("dialog", { name: "Exact time" });
    await act(async () => {
      fireEvent.blur(trigger);
    });
    expect(
      screen.getByRole("dialog", { name: "Exact time" }),
    ).toBeInTheDocument();
  });

  test("keeps itself current on an open page", async () => {
    render(
      <Providers>
        <EventTime at={new Date(Date.now() - 30_000).toISOString()} />
      </Providers>,
    );
    const label = () =>
      document.querySelector("[data-event-time] time")?.textContent;
    expect(label()).toMatch(/seconds? ago|now/);
    await act(async () => {
      advanceNowForTests(61 * MINUTE);
    });
    expect(label()).toBe("1 hour ago");
  });

  test("a label that mounts between ticks reads the clock as of now, and so do the ones already on the page", async () => {
    const tick = Date.now();
    try {
      setSystemTime(new Date(tick));
      render(
        <Providers>
          <EventTime at={new Date(tick - 30_000).toISOString()} />
        </Providers>,
      );
      const labels = () =>
        [...document.querySelectorAll("[data-event-time] time")].map(
          (node) => node.textContent,
        );
      expect(labels()).toEqual(["30 seconds ago"]);
      setSystemTime(new Date(tick + 40_000));
      render(
        <Providers>
          <EventTime at={new Date(tick + 10_000).toISOString()} />
        </Providers>,
      );
      expect(labels()).toEqual(["1 minute ago", "30 seconds ago"]);
    } finally {
      setSystemTime();
    }
  });

  test("an event a few seconds ahead of the page's clock reads now, never in the future", () => {
    const now = Date.parse("2026-10-14T15:00:00.000Z");
    expect(
      eventTimeLabel(new Date(now + 5_000).toISOString(), "en", TZ, now),
    ).toBe("now");
  });

  test("a notification and a comment of the same moment read the same", () => {
    const at = new Date(Date.now() - 3 * 60 * MINUTE).toISOString();
    const notification = {
      id: "1",
      kind: "mention",
      actor: { id: "9", handle: "bia", name: "Bia", kind: "HUMAN" },
      entityType: "TASK",
      entityId: "51",
      path: "/t/51#c-7",
      task: { id: "51", title: "Tarefa 1" },
      project: { id: "9", title: "Clientes" },
      excerpt: null,
      dueAt: null,
      review: null,
      readAt: null,
      archivedAt: null,
      createdAt: at,
    } as unknown as Notification;
    render(
      <Providers>
        <NotificationItem notification={notification} onOpen={() => {}} />
        <div data-comment>
          <EventTime at={at} />
        </div>
      </Providers>,
    );
    const times = [...document.querySelectorAll("[data-event-time]")].map(
      (node) => node.textContent,
    );
    expect(times).toHaveLength(2);
    expect(times[0]).toBe(times[1]);
    expect(times[0]).toContain("3 hours ago");
  });
});

// NOTE: fazer-ai/projects#1005. A box left open over a list that scrolled its trigger away floated over
// whatever took the trigger's place. It closes when the trigger leaves the view, pinned or not, and
// without fading, so it is not the layer an Escape goes to either (Codex r1 and r2 on #1007). Whether
// the trigger is in view is an IntersectionObserver's answer, which happy-dom never gives: here it is
// a stand-in the test answers, and the clipping by a real scroller is measured in Chromium
// (layout-tests).
describe("EventTime: a trigger scrolled out of view (#1005)", () => {
  type Observed = {
    callback: IntersectionObserverCallback;
    target: Element | null;
  };
  const observers = new Set<Observed>();
  const original = globalThis.IntersectionObserver;
  class StandIn {
    private readonly self: Observed;
    constructor(callback: IntersectionObserverCallback) {
      this.self = { callback, target: null };
    }
    observe(target: Element) {
      this.self.target = target;
      observers.add(this.self);
    }
    unobserve() {}
    disconnect() {
      observers.delete(this.self);
    }
    takeRecords() {
      return [];
    }
  }
  beforeEach(() => {
    globalThis.IntersectionObserver =
      StandIn as unknown as typeof IntersectionObserver;
  });
  afterEach(() => {
    globalThis.IntersectionObserver = original;
    observers.clear();
  });

  // NOTE: `ratio` is how much of the trigger is in view: 0 with `isIntersecting` is a trigger only
  // touching the clipping edge.
  async function scrollTrigger(ratio: number) {
    await act(async () => {
      for (const observed of [...observers]) {
        observed.callback(
          [
            {
              isIntersecting: true,
              intersectionRatio: ratio,
              target: observed.target,
            } as IntersectionObserverEntry,
          ],
          observed as unknown as IntersectionObserver,
        );
      }
    });
  }

  function trigger() {
    return document.querySelector("[data-event-time]") as HTMLElement;
  }

  function box() {
    return screen.queryByRole("dialog", { name: "Exact time" });
  }

  async function pinned() {
    render(
      <Providers>
        <EventTime at="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    await act(async () => {
      fireEvent.click(trigger());
    });
    await screen.findByRole("dialog", { name: "Exact time" });
  }

  function InModal() {
    const modal = useModalController();
    const opened = useRef(false);
    useEffect(() => {
      if (opened.current) return;
      opened.current = true;
      modal.open();
    }, [modal]);
    return (
      <Modal modal={modal} title="Panel">
        <EventTime at="2026-09-02T12:00:00.000Z" />
      </Modal>
    );
  }

  test("a box a click pinned closes when its trigger leaves the view, and stays closed when it returns", async () => {
    await pinned();
    await scrollTrigger(0.005);
    expect(box()).toBeNull();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    await scrollTrigger(1);
    expect(box()).toBeNull();
    await act(async () => {
      fireEvent.click(trigger());
    });
    expect(
      await screen.findByRole("dialog", { name: "Exact time" }),
    ).toBeInTheDocument();
  });

  // NOTE: the pin goes with the box: a stale one made the next hover's box refuse to close.
  test("after a pinned box closed with its trigger, a hover's box follows the pointer away", async () => {
    await pinned();
    await scrollTrigger(0);
    await scrollTrigger(1);
    await act(async () => {
      fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    });
    await screen.findByRole("dialog", { name: "Exact time" });
    await act(async () => {
      fireEvent.pointerLeave(trigger(), { pointerType: "mouse" });
    });
    await waitFor(() => expect(box()).toBeNull());
  });

  test("a trigger only touching the clipping edge is out of view", async () => {
    await pinned();
    await scrollTrigger(0);
    expect(box()).toBeNull();
  });

  test("a trigger still showing a part of itself keeps its box", async () => {
    await pinned();
    await scrollTrigger(0.2);
    expect(box()).toBeInTheDocument();
  });

  test("an Escape after the trigger left closes the dialog around it", async () => {
    render(
      <Providers>
        <InModal />
      </Providers>,
    );
    await screen.findByRole("dialog", { name: "Panel" });
    await act(async () => {
      fireEvent.click(trigger());
    });
    await screen.findByRole("dialog", { name: "Exact time" });
    await scrollTrigger(0);
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Panel" })).toBeNull(),
    );
  });

  test("a box a hover opened closes when its trigger leaves the view", async () => {
    render(
      <Providers>
        <EventTime at="2026-09-02T12:00:00.000Z" />
      </Providers>,
    );
    await act(async () => {
      fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    });
    await screen.findByRole("dialog", { name: "Exact time" });
    await scrollTrigger(0);
    expect(box()).toBeNull();
  });
});
