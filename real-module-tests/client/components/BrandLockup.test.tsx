/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { BrandLockup } from "@/client/components/BrandLockup";
import { ThemeProvider } from "@/client/contexts/ThemeContext";

// NOTE: against the real ThemeContext, which the page tests in tests/ replace with a stub.
describe("BrandLockup with the real ThemeContext", () => {
  afterEach(() => {
    cleanup();
    localStorage.removeItem("@app:theme");
  });

  // NOTE: the mark is drawn bare, so each theme needs its own file: one tile behind both read as
  // a dark square on the light theme.
  test.each([
    ["dark", "/assets/logo-mark.png"],
    ["light", "/assets/logo-mark-light.png"],
  ])("the %s theme shows %s, and the project ships it", async (theme, file) => {
    localStorage.setItem("@app:theme", theme);
    const { container } = render(
      <ThemeProvider>
        <BrandLockup brand={{ product: "projects" }} />
      </ThemeProvider>,
    );
    const { pathname } = new URL(
      container.querySelector("img")?.src ?? "",
      "http://localhost",
    );
    expect(pathname).toBe(file);
    expect(await Bun.file(join("public", pathname)).exists()).toBe(true);
  });
});
