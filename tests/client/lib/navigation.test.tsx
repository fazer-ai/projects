/// <reference lib="dom" />

import { describe, expect, test } from "bun:test";
import {
  filterNavItems,
  groupNavItems,
  NAV_ITEMS,
  type NavItem,
} from "@/client/lib/navigation";

describe("navigation", () => {
  test("includes base routes", () => {
    const paths = NAV_ITEMS.map((item) => item.to);
    expect(paths).toContain("/minhas");
    expect(
      NAV_ITEMS.find((item) => item.to === "/minhas")?.children?.map(
        (child) => child.to,
      ),
    ).toEqual(["/minhas/hoje", "/minhas/proximos"]);
    expect(paths).toContain("/admin");
  });

  test("filterNavItems hides admin routes for non-admin roles", () => {
    const items = filterNavItems(NAV_ITEMS, "USER");
    expect(items.every((item) => !item.requireAdmin)).toBe(true);
    expect(items.map((i) => i.to)).not.toContain("/admin");
  });

  test("filterNavItems hides admin routes when role is undefined", () => {
    const items = filterNavItems(NAV_ITEMS, undefined);
    expect(items.every((item) => !item.requireAdmin)).toBe(true);
  });

  test("filterNavItems includes admin routes for ADMIN role", () => {
    const items = filterNavItems(NAV_ITEMS, "ADMIN");
    expect(items.find((i) => i.to === "/admin")).toBeDefined();
  });

  // NOTE: fazer-ai/projects#80: the admin Agents screen became the oversight section of /admin
  // and a person's agents live in Settings, so no item points at the old screen.
  test("no item points at the old admin agents screen", () => {
    expect(NAV_ITEMS.map((i) => i.to)).not.toContain("/admin/agents");
  });

  // NOTE: fazer-ai/projects#703. The Admin's sections are routes under /admin, so its item matches
  // below its path too; with `end` it went dark on /admin/users, where /admin itself lands.
  test("the Admin item stays current on its sections", () => {
    expect(NAV_ITEMS.find((i) => i.to === "/admin")?.end).toBeFalsy();
  });

  test("groupNavItems keeps unsectioned items in one headless group", () => {
    const groups = groupNavItems(NAV_ITEMS);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.section).toBeNull();
    expect(groups[0]?.items).toHaveLength(NAV_ITEMS.length);
  });

  test("groupNavItems splits consecutive items by section", () => {
    const icon = () => null;
    const admin = { labelKey: "nav.sectionAdmin", defaultLabel: "Admin" };
    const items: NavItem[] = [
      { to: "/", labelKey: "a", defaultLabel: "A", icon },
      { to: "/b", labelKey: "b", defaultLabel: "B", icon, section: admin },
      { to: "/c", labelKey: "c", defaultLabel: "C", icon, section: admin },
    ];
    const groups = groupNavItems(items);
    expect(groups.map((g) => g.section?.labelKey ?? null)).toEqual([
      null,
      "nav.sectionAdmin",
    ]);
    expect(groups[1]?.items.map((i) => i.to)).toEqual(["/b", "/c"]);
  });
});
