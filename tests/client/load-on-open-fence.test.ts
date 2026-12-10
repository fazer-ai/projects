import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#243. A popover or menu that loads what it shows when it opens keeps one
// size on screen only if it waits for its first answer before it is drawn, shows its loading state
// after a while instead, holds that state's height until it closes, and keeps what it showed through
// the exit animation. That lifecycle is one hook, `useLoadOnOpen` (it was PickerPopover's own, #237,
// and the notification bell drew a tall loading state and shrank into its list). This walks the
// source, so a new floating layer that loads cannot draw its loading state its own way.

// NOTE: the floating Radix layers. A dialog is a page of its own (its size is the layout's), and a
// tooltip never loads.
const FLOATING_CONTENT =
  /<(Popover|DropdownMenu|HoverCard|Select|ContextMenu|Menubar|NavigationMenu)Primitive\.Content\b/;
// NOTE: what a component that loads looks like: a read hook, a promise it waits on, or the loading
// state it draws.
const LOADS =
  /\buse(Live)?Resource\(|\.then\(|<Skeleton\b|<DataBoundary\b|\bloading\b/;

async function clientSources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
    files.push({ path, text: await Bun.file(path).text() });
  }
  return files;
}

describe("floating layers that load on open", () => {
  test("the walk finds the layers it is about", async () => {
    const found = (await clientSources())
      .filter(({ text }) => FLOATING_CONTENT.test(text) && LOADS.test(text))
      .map(({ path }) => path);
    expect(found).toContain("src/client/components/tasks/PickerPopover.tsx");
    expect(found).toContain(
      "src/client/components/notifications/NotificationBell.tsx",
    );
  });

  test("every one of them goes through useLoadOnOpen", async () => {
    const misses = (await clientSources())
      .filter(({ text }) => FLOATING_CONTENT.test(text) && LOADS.test(text))
      .filter(
        ({ text }) =>
          !/\buseLoadOnOpen\(/.test(text) ||
          !/\{\.\.\.(\w+\.)?contentProps\}/.test(text) ||
          !/\brevealClassName\b/.test(text),
      )
      .map(({ path }) => path);
    expect(misses).toEqual([]);
  });

  // NOTE: holdout s8 on #247. A list that loads as you type (the header search, the `@` mentions) is
  // a floating layer too, opened by a keystroke rather than a click, and showed nothing while its
  // answer was pending. It goes through one state machine, `useTypeahead` (Codex r5 on #247): loading
  // rows past the same wait with nothing on screen, the height latched only by them.
  test("every list that loads as you type shows a slow answer's loading state", async () => {
    const lists = (await clientSources()).filter(
      ({ text }) =>
        /role="listbox"/.test(text) &&
        LOADS.test(text) &&
        !FLOATING_CONTENT.test(text),
    );
    expect(lists.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "src/client/components/MarkdownEditor.tsx",
        "src/client/components/tasks/TaskSearchField.tsx",
      ]),
    );
    const misses = lists
      .filter(({ text }) => !/\buseTypeahead\(/.test(text))
      .map(({ path }) => path);
    expect(misses).toEqual([]);
  });

  test("nobody hides a floating layer by hand, around the hook", async () => {
    const hits = (await clientSources())
      .filter(({ path }) => !path.endsWith("hooks/useLoadOnOpen.ts"))
      .filter(({ text }) => text.includes("data-floating-hidden"))
      .map(({ path }) => path);
    expect(hits).toEqual([]);
  });
});
