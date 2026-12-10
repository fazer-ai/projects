import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#288, verifier s6 on #293. The attachment limits are read once per tab
// only while `ViewRoutes` mounts their provider, enabled for a signed-in user, around the task panel
// host; without it every files section and editor reads them for itself again (three per panel).
// No test renders `ViewRoutes` whole, so this reads its source.

describe("ViewRoutes mounts the attachment limits provider", () => {
  test("enabled for a signed-in user, around the routes and the task panel host", async () => {
    const source = await Bun.file(
      "src/client/components/ViewRoutes.tsx",
    ).text();
    const open = source.indexOf("<AttachmentLimitsProvider enabled={!!user}>");
    const close = source.indexOf("</AttachmentLimitsProvider>");
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    const inside = source.slice(open, close);
    expect(inside).toContain("<TaskPanelHost");
    expect(inside).toContain("<Routes");
  });
});
