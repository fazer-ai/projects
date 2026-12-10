import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#237. A modal Radix dialog (react-remove-scroll underneath) cancels every
// wheel and touch move whose target is outside its own content. A popover, menu or tooltip that
// portals to <body> from inside one is outside it, so its list never scrolled (measured in the task
// panel: scrollTop stayed at 0 after a 300px wheel; the same list moved into the panel scrolled to
// 300). Each modal therefore hands its content node down (`PortalContainerProvider`), and every
// floating portal takes it (`usePortalContainer()`), which is <body> outside any modal. A dialog's
// own portal is left alone on purpose: stacking is decided by open order at the end of <body>
// (docs/modals.md). This walks the source, so a new popover cannot forget it.

const PORTAL = /<(\w+)\.Portal\b([^>]*)>/g;

async function clientSources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Glob("src/client/**/*.tsx").scan(".")) {
    files.push({ path, text: await Bun.file(path).text() });
  }
  return files;
}

function portalsOf(text: string) {
  return [...text.matchAll(PORTAL)].map((match) => ({
    primitive: match[1] ?? "",
    attributes: match[2] ?? "",
    line: text.slice(0, match.index).split("\n").length,
  }));
}

describe("floating portals inside a modal", () => {
  test("the walk finds the portals it is about", async () => {
    const files = await clientSources();
    const found = files.flatMap(({ path, text }) =>
      portalsOf(text).map((p) => `${path}:${p.primitive}`),
    );
    expect(found).toContain(
      "src/client/components/tasks/PickerPopover.tsx:PopoverPrimitive",
    );
    expect(found).toContain("src/client/components/Modal.tsx:DialogPrimitive");
    expect(
      found.filter((entry) => entry.includes("DropdownMenuPrimitive")).length,
    ).toBeGreaterThan(0);
    expect(
      found.filter((entry) => entry.includes("TooltipPrimitive")).length,
    ).toBeGreaterThan(0);
  });

  test("every popover, menu and tooltip portal goes into the modal around it", async () => {
    const misses: string[] = [];
    for (const { path, text } of await clientSources()) {
      for (const portal of portalsOf(text)) {
        if (portal.primitive === "DialogPrimitive") continue;
        if (
          !/\bcontainer=\{/.test(portal.attributes) ||
          !text.includes("usePortalContainer(")
        ) {
          misses.push(`${path}:${portal.line} ${portal.primitive}.Portal`);
        }
      }
    }
    expect(misses).toEqual([]);
  });

  test("every modal dialog hands its content down as the portal container", async () => {
    const misses: string[] = [];
    for (const { path, text } of await clientSources()) {
      if (!text.includes("<DialogPrimitive.Content")) continue;
      if (!text.includes("<PortalContainerProvider")) misses.push(path);
    }
    expect(misses).toEqual([]);
  });

  test("nothing portals by hand, around the container", async () => {
    const hits: string[] = [];
    for await (const path of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
      const text = await Bun.file(path).text();
      if (/\bcreatePortal\s*\(/.test(text)) hits.push(path);
    }
    expect(hits).toEqual([]);
  });
});
