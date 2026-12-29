import { describe, expect, test } from "bun:test";
import { buildBreadcrumbs } from "@/client/lib/breadcrumbs";
import { SETTINGS_SECTIONS } from "@/client/pages/settings/SettingsLayout";

describe("breadcrumbs", () => {
  test("returns empty array on root", () => {
    expect(buildBreadcrumbs("/")).toEqual([]);
  });

  test("returns single crumb for top-level page", () => {
    const crumbs = buildBreadcrumbs("/admin");
    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]).toMatchObject({
      labelKey: "nav.admin",
      to: undefined,
    });
  });

  // NOTE: fazer-ai/projects#703. A section of the Admin names itself after the Admin, which links back.
  test("a section of the Admin names itself after the Admin", () => {
    expect(buildBreadcrumbs("/admin/deletions")).toEqual([
      { labelKey: "nav.admin", defaultLabel: "Admin", to: "/admin" },
      {
        labelKey: "admin.tabs.deletions",
        defaultLabel: "Scheduled deletions",
        to: undefined,
      },
    ]);
  });

  // NOTE: Codex r1 on #986. The router decodes a segment and ignores case; the trail names the same
  // section the page shows.
  test("names a section reached by another case or a percent-escape", () => {
    for (const path of [
      "/admin/Limits",
      "/admin/%6Cimits",
      "/Settings/Profile",
    ]) {
      expect(buildBreadcrumbs(path).at(-1)?.labelKey, path).toBe(
        path.startsWith("/Settings") ? "settings.profile" : "admin.tabs.limits",
      );
    }
  });

  test("builds nested trail with links except the last", () => {
    const crumbs = buildBreadcrumbs("/settings/profile");
    expect(crumbs).toHaveLength(2);
    expect(crumbs[0]).toMatchObject({
      labelKey: "settings.title",
      to: "/settings",
    });
    expect(crumbs[1]).toMatchObject({
      labelKey: "settings.profile",
      to: undefined,
    });
  });

  // NOTE: fazer-ai/projects#1574.
  test("every section of the settings menu names itself in the trail, with the menu's words", () => {
    for (const { to, labelKey, defaultLabel } of SETTINGS_SECTIONS)
      expect(buildBreadcrumbs(to), to).toEqual([
        {
          labelKey: "settings.title",
          defaultLabel: "Settings",
          to: "/settings",
        },
        { labelKey, defaultLabel, to: undefined },
      ]);
  });

  test("labels the settings sections, Agents included", () => {
    expect(buildBreadcrumbs("/settings/agents").map((c) => c.labelKey)).toEqual(
      ["settings.title", "settings.agents"],
    );
    expect(
      buildBreadcrumbs("/settings/notifications").map((c) => c.labelKey),
    ).toEqual(["settings.title", "settings.notifications"]);
  });

  test("ignores unknown segments silently", () => {
    const crumbs = buildBreadcrumbs("/settings/unknown");
    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]).toMatchObject({
      labelKey: "settings.title",
      to: undefined,
    });
  });
});
