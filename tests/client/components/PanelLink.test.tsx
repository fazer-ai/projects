import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { PanelLink } from "@/client/components/notifications/PanelLink";
import { TaskNavigationProvider } from "@/client/lib/taskLinks";

afterEach(cleanup);

let where = "";
let back: () => void = () => {};
function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  where = location.pathname;
  back = () => navigate(-1);
  return null;
}

function Gated({ to }: { to: string }) {
  const guardRef = useRef<(action: () => unknown) => unknown>((action) =>
    action(),
  );
  return (
    <TaskNavigationProvider guardRef={guardRef}>
      <PanelLink to={to} live>
        Go
      </PanelLink>
      <Where />
    </TaskNavigationProvider>
  );
}

describe("PanelLink", () => {
  // NOTE: fazer-ai/projects#1130, Codex r3 on #1131. Under a navigation gate the link navigates by
  // hand, and a plain navigate pushed the same address again, so the first Back went nowhere. It
  // replaces the entry, as a router Link does on its own address.
  test("a click on the address already on screen adds no history entry", () => {
    render(
      <MemoryRouter
        initialEntries={["/minhas", "/settings/notifications"]}
        initialIndex={1}
      >
        <Gated to="/settings/notifications" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Go" }));
    expect(where).toBe("/settings/notifications");
    act(() => back());
    expect(where).toBe("/minhas");
  });

  test("a click on another address still adds an entry", () => {
    render(
      <MemoryRouter initialEntries={["/minhas"]}>
        <Gated to="/settings/notifications" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Go" }));
    expect(where).toBe("/settings/notifications");
    act(() => back());
    expect(where).toBe("/minhas");
  });
});
