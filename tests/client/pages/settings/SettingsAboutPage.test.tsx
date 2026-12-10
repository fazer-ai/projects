/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { EDITION } from "@/shared/edition";
import { stubModule } from "@/tests/utils/stub-module";

let legal: { termsUrl: string | null; privacyUrl: string | null } = {
  termsUrl: null,
  privacyUrl: null,
};
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ legal }),
});

const { SettingsAboutPage } = await import(
  "@/client/pages/settings/SettingsAboutPage"
);

afterEach(() => {
  cleanup();
  legal = { termsUrl: null, privacyUrl: null };
});

describe("SettingsAboutPage", () => {
  // NOTE: the template's page linked its repository and its stack credits; the
  // sidebar footer lost the same kind of links in #236. What is left is the
  // product's documentation (fazer-ai/docs#49) and the template's credit
  // (AboutCreditSection, fazer-ai/projects#625).
  test("shows the build details and links only to the documentation and the template's credit", () => {
    const { container } = render(<SettingsAboutPage />);
    expect(
      [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual(["https://docs.fazer.ai/en/docs/projects", "https://fazer.ai"]);
    // NOTE: fazer-ai/docs#49. The documentation is a row of About, in a new tab, never a sidebar item.
    const docs = container.querySelector(
      'a[href="https://docs.fazer.ai/en/docs/projects"]',
    );
    expect(docs?.getAttribute("target")).toBe("_blank");
    expect(container.textContent).toContain("dev");
  });

  test("names the edition this tree is and its license", () => {
    const { getByText } = render(<SettingsAboutPage />);
    // NOTE: every edition carries this test, and each tree's `EDITION` is its own.
    const { name, license } = {
      saas: { name: "Cloud", license: "Proprietary" },
      pro: { name: "Pro", license: "EULA of the Pro edition" },
      free: { name: "Free", license: "Apache License 2.0" },
    }[EDITION];
    expect(getByText("Edition")).toBeTruthy();
    expect(getByText(name)).toBeTruthy();
    expect(getByText(license)).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#861. With TERMS_URL and PRIVACY_URL set, the page links both in a new tab.
  test("links the terms of use and the privacy policy when they are set", () => {
    legal = {
      termsUrl: "https://fazer.ai/termos-projects",
      privacyUrl: "https://fazer.ai/privacidade",
    };
    const { getByRole } = render(<SettingsAboutPage />);
    for (const [name, href] of [
      ["Terms of Use", "https://fazer.ai/termos-projects"],
      ["Privacy Policy", "https://fazer.ai/privacidade"],
    ] as const) {
      const link = getByRole("link", { name });
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBe("_blank");
    }
  });
});
