import { describe, expect, test } from "bun:test";
import path from "node:path";

const LAYOUT = path.resolve(
  import.meta.dir,
  "../../src/client/components/Layout.tsx",
);

// NOTE: fazer-ai/projects#202. The offline banner only exists where the shell mounts it, and the
// shell needs every app provider to render, so this reads the source: the banner sits in the
// content panel, right under the header, on every protected page.
describe("the offline banner in the app shell", () => {
  test("Layout renders it under the header", async () => {
    const layout = await Bun.file(LAYOUT).text();
    expect(layout).toContain(
      'import { OfflineBanner } from "@/client/components/OfflineBanner";',
    );
    expect(layout).toMatch(/<Header \/>\s*<OfflineBanner \/>/);
  });

  // NOTE: Codex r6 on #437. The task panel covers the shell (and hides it from assistive
  // technology), so it carries the banner too.
  test("the task panel renders it as well", async () => {
    const panel = await Bun.file(
      path.resolve(
        import.meta.dir,
        "../../src/client/components/TaskPanel.tsx",
      ),
    ).text();
    expect(panel).toContain(
      'import { OfflineBanner } from "@/client/components/OfflineBanner";',
    );
    expect(panel).toContain("<OfflineBanner />");
  });
});
