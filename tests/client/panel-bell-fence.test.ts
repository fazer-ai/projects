import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#389. The app's one task panel (`ViewRoutes`) must carry the bell in its
// header: the sheet covers the header's bell and, as a modal, hides and blocks it. No unit test renders
// the real `ViewRoutes` (it needs the whole signed-in app), so this reads its source.
describe("the task panel's bell (#389)", () => {
  test("ViewRoutes hands the panel the app's NotificationBell", async () => {
    const source = await Bun.file(
      `${import.meta.dir}/../../src/client/components/ViewRoutes.tsx`,
    ).text();
    const start = source.indexOf("<TaskPanelHost");
    expect(start).toBeGreaterThan(-1);
    const host = source.slice(start, source.indexOf("/>\n", start));
    expect(host).toContain("headerActions={<NotificationBell />}");
  });
});

// NOTE: fazer-ai/projects#408. The project's comments sheet is the same kind of modal side sheet, so
// it covers and hides the header's bell the same way; it carries its own, as the task panel does.
describe("the project comments sheet's bell (#408)", () => {
  test("ProjectCommentsSheet hands its Modal the app's NotificationBell", async () => {
    const source = await Bun.file(
      `${import.meta.dir}/../../src/client/pages/ProjectPage.tsx`,
    ).text();
    const sheet = source.indexOf("function ProjectCommentsSheet");
    expect(sheet).toBeGreaterThan(-1);
    const start = source.indexOf("<Modal", sheet);
    const modal = source.slice(start, source.indexOf(">\n", start));
    expect(modal).toContain("headerActions={<NotificationBell />}");
  });
});
