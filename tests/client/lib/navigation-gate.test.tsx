import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { type Location, MemoryRouter, useLocation } from "react-router";
import { useOpenNotification } from "@/client/components/notifications/useOpenNotification";
import type { Notification } from "@/client/lib/notifications";
import {
  TaskNavigationProvider,
  useTaskNavigation,
} from "@/client/lib/taskLinks";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: Codex r3 on #356. A notification of a comment on a project (from the bell, or the operating
// system's, which `BrowserNotifier` opens the same way) goes through the app's navigation gate: the
// task panel's guard and then a routed sheet's that published one (a project's comments with a
// draft). The page changes only once every guard let it.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

let current: Location | null = null;
function Probe() {
  current = useLocation();
  return null;
}

const notification = {
  id: "41",
  kind: "comment",
  entityType: "PROJECT",
  entityId: "9",
  path: "/p/9#c-5",
  task: null,
  readAt: "2026-10-12T12:00:00.000Z",
} as unknown as Notification;

function Sheet({ onAsk }: { onAsk: (proceed: () => void) => void }) {
  const gate = useTaskNavigation();
  useEffect(() => gate?.publishGuard((action) => onAsk(action)), [gate, onAsk]);
  return null;
}

let open: (n: Notification) => void = () => {};
function Opener() {
  open = useOpenNotification();
  return null;
}

describe("the navigation gate (fazer-ai/projects#340)", () => {
  test("a project notification waits for a published sheet guard, and goes once it lets it", () => {
    restore = installFakeApi({}).restore;
    const asks: (() => void)[] = [];
    const panelGuard = { current: (action: () => void) => action() };
    render(
      <MemoryRouter initialEntries={["/p/3#comentarios"]}>
        <TaskNavigationProvider guardRef={panelGuard}>
          <Sheet onAsk={(proceed) => asks.push(proceed)} />
          <Opener />
          <Probe />
        </TaskNavigationProvider>
      </MemoryRouter>,
    );
    act(() => open(notification));
    expect(asks).toHaveLength(1);
    expect(current?.pathname).toBe("/p/3");
    act(() => asks[0]?.());
    expect(current?.pathname).toBe("/p/9");
    expect(current?.hash).toBe("#c-5");
  });

  test("with no sheet published, a project notification goes at once", () => {
    restore = installFakeApi({}).restore;
    const panelGuard = { current: (action: () => void) => action() };
    render(
      <MemoryRouter initialEntries={["/p/3"]}>
        <TaskNavigationProvider guardRef={panelGuard}>
          <Opener />
          <Probe />
        </TaskNavigationProvider>
      </MemoryRouter>,
    );
    act(() => open(notification));
    expect(current?.pathname).toBe("/p/9");
  });

  // NOTE: fazer-ai/projects#388. The panel's guard gets back the sheet's answer from the action it
  // runs, so it can stay released while the sheet asks, and know whether the page changed.
  test("the panel's guard gets the sheet's answer back from its action", async () => {
    restore = installFakeApi({}).restore;
    const answers: unknown[] = [];
    const panelGuard = {
      current: (action: () => unknown) => {
        answers.push(action());
        return answers.at(-1);
      },
    };
    let keep: (went: boolean) => void = () => {};
    function AskingSheet() {
      const gate = useTaskNavigation();
      useEffect(
        () =>
          gate?.publishGuard(
            () =>
              new Promise<boolean>((resolve) => {
                keep = resolve;
              }),
          ),
        [gate],
      );
      return null;
    }
    render(
      <MemoryRouter initialEntries={["/p/3#comentarios"]}>
        <TaskNavigationProvider guardRef={panelGuard}>
          <AskingSheet />
          <Opener />
          <Probe />
        </TaskNavigationProvider>
      </MemoryRouter>,
    );
    act(() => open(notification));
    expect(answers).toHaveLength(1);
    expect(answers[0]).toBeInstanceOf(Promise);
    keep(false);
    expect(await answers[0]).toBe(false);
    expect(current?.pathname).toBe("/p/3");
  });
});
