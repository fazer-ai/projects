/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { Bell, Info } from "lucide-react";
import { MemoryRouter } from "react-router";
import { SectionNav } from "@/client/components/SectionNav";

afterEach(() => cleanup());

describe("SectionNav", () => {
  // NOTE: verifier on #986. The phone's row is a grid in at most two rows: as many equal columns as
  // half the sections, rounded up (the Admin's seven are 4 + 3, Settings' nine 5 + 4, the Free
  // Admin's six 3 + 3).
  test("lays the sections in at most two rows of equal columns", () => {
    for (const [count, columns] of [
      [9, "grid-cols-5"],
      [7, "grid-cols-4"],
      [6, "grid-cols-3"],
    ] as const) {
      render(
        <MemoryRouter>
          <SectionNav
            label="Sections"
            layout="settings"
            current={undefined}
            items={Array.from({ length: count }, (_, i) => ({
              to: `/s${i}`,
              label: `Section ${i}`,
              icon: Bell,
            }))}
          />
        </MemoryRouter>,
      );
      expect(
        screen.getByRole("navigation", { name: "Sections" }),
        String(count),
      ).toHaveClass("grid", columns);
      cleanup();
    }
  });

  function draw(layout: "settings" | "admin") {
    render(
      <MemoryRouter>
        <SectionNav
          label="Sections"
          layout={layout}
          current="/b"
          items={[
            { to: "/a", label: "Notifications", icon: Bell },
            {
              to: "/b",
              label: "Scheduled deletions",
              shortLabel: "Deletions",
              icon: Info,
            },
          ]}
        />
      </MemoryRouter>,
    );
    return screen.getByRole("navigation", { name: "Sections" });
  }

  // NOTE: the Admin and Settings rows read the same: no gap between the links on a phone, only in
  // the column beside the content.
  test("leaves no gap between the links of the phone's row, in both layouts", () => {
    for (const layout of ["settings", "admin"] as const) {
      const nav = draw(layout);
      const phone = nav.className
        .split(/\s+/)
        .filter((c) => !c.startsWith("@"));
      expect(
        phone.filter((c) => /^gap/.test(c)),
        layout,
      ).toEqual([]);
      expect(nav.className, layout).toMatch(/@\S+:gap-1/);
      cleanup();
    }
  });

  test("names a short-labelled link by its whole label, and marks the current one", () => {
    draw("admin");
    const link = screen.getByRole("link", { name: "Scheduled deletions" });
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(link.textContent).toContain("Deletions");
    expect(
      screen
        .getByRole("link", { name: "Notifications" })
        .getAttribute("aria-current"),
    ).toBeNull();
  });
});
