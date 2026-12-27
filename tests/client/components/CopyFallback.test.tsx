/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

const { CopyButton } = await import("@/client/components/CopyButton");
const { CopyField } = await import("@/client/components/CopyField");
const { CopyFallbackProvider } = await import(
  "@/client/components/CopyFallback"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { useCopyLink } = await import("@/client/hooks/useCopyLink");

// NOTE: fazer-ai/projects#1490. A clipboard the browser refuses: the text goes on screen to be copied
// by hand, from every copy of the app.
let refuse = true;
let copied = "";
const real = Object.getOwnPropertyDescriptor(navigator, "clipboard");
beforeEach(() => {
  refuse = true;
  copied = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (refuse) throw new Error("NotAllowedError");
        copied = text;
      },
    },
  });
});
afterEach(() => {
  cleanup();
  if (real) Object.defineProperty(navigator, "clipboard", real);
  else Reflect.deleteProperty(navigator, "clipboard");
});

const TEXT = "first line\nsecond line";

function LinkButton() {
  const copyLink = useCopyLink();
  return (
    <button type="button" onClick={() => void copyLink("/t/12")}>
      Link
    </button>
  );
}

function GoButton() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate("/other")}>
      Go
    </button>
  );
}

const mount = () =>
  render(
    <MemoryRouter>
      <ToastProvider>
        <CopyFallbackProvider>
          <CopyButton value={TEXT} label="Copy instructions" />
          <LinkButton />
          <GoButton />
          <TooltipPrimitive.Provider>
            <CopyField value={TEXT} copyLabel="Copy token" />
          </TooltipPrimitive.Provider>
        </CopyFallbackProvider>
      </ToastProvider>
    </MemoryRouter>,
  );

const shownText = async () =>
  (await screen.findByRole("textbox", {
    name: "Text to copy",
  })) as HTMLTextAreaElement;

describe("copying with a clipboard the browser refuses", () => {
  test("shows the whole text, selected and read only", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Copy instructions" }));
    const area = await shownText();
    expect(area.value).toBe(TEXT);
    expect(area.readOnly).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(area));
    expect(area.selectionStart).toBe(0);
    expect(area.selectionEnd).toBe(TEXT.length);
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.queryByText("Could not copy")).toBeNull();
  });

  test("a code field shows its text too", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Copy token" }));
    expect((await shownText()).value).toBe(TEXT);
  });

  test("a link shows its whole address", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    expect((await shownText()).value).toMatch(/\/t\/12$/);
    expect(screen.queryByText("Link copied")).toBeNull();
  });

  // NOTE: Claude r3 on #1492: what was copied may be a key, so it never stays over the next page.
  test("Escape closes it, and so does a change of page", async () => {
    mount();
    for (const leave of [
      () =>
        fireEvent.keyDown(document.activeElement ?? document, {
          key: "Escape",
        }),
      () => fireEvent.click(screen.getByText("Go")),
    ]) {
      fireEvent.click(
        screen.getByRole("button", { name: "Copy instructions" }),
      );
      const area = await shownText();
      expect(area.value).toBe(TEXT);
      leave();
      await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    }
  });

  test("a clipboard that takes the text shows nothing more", async () => {
    refuse = false;
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Copy instructions" }));
    await screen.findByText("Copied");
    expect(copied).toBe(TEXT);
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
