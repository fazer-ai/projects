/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { BrandLockup } from "@/client/components/BrandLockup";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { BRAND_NAME } from "@/client/lib/brand";

async function shipped(img: HTMLImageElement | null) {
  const { pathname } = new URL(img?.src ?? "", "http://localhost");
  return Bun.file(join("public", pathname)).exists();
}

describe("BrandLockup", () => {
  afterEach(cleanup);

  test("without the project's own branding, shows the fazer.ai logo the template ships", async () => {
    const { container } = render(
      <ThemeProvider>
        <BrandLockup brand={null} />
      </ThemeProvider>,
    );
    const img = container.querySelector("img");
    expect(img?.getAttribute("alt")).toBe(BRAND_NAME);
    expect(container.querySelector("svg")).toBeNull();
    expect(await shipped(img)).toBe(true);
  });

  // NOTE: the wordmark is a path and the visible name sits beside it, so assistive tech gets one
  // label carrying both instead of a nameless image and a stray word.
  test("with it, names the brand and the product once, for assistive tech", () => {
    const { container } = render(
      <ThemeProvider>
        <BrandLockup brand={{ product: "projects" }} />
      </ThemeProvider>,
    );
    expect(screen.getByText(`${BRAND_NAME} projects`)).toBeTruthy();
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("");
  });

  // NOTE: which file each theme gets is checked against the real ThemeContext in
  // real-module-tests/client/components/BrandLockup.test.tsx, since other files here mock it.
  test("with it, shows a mark the project ships", async () => {
    const { container } = render(
      <ThemeProvider>
        <BrandLockup size="lg" brand={{ product: "projects" }} />
      </ThemeProvider>,
    );
    expect(await shipped(container.querySelector("img"))).toBe(true);
  });
});
