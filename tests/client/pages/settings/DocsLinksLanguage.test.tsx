/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/docs#49. The documentation links open in the interface's language: with the
// interface in Portuguese, the pt-BR page, which has no prefix.
const { default: i18n } = await import("@/client/lib/i18n");
const t = i18n.getFixedT("pt-BR");
await stubModule("react-i18next", {
  useTranslation: () => ({
    t,
    i18n: { language: "pt-BR", changeLanguage: async () => {} },
  }),
});
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ legal: { termsUrl: null, privacyUrl: null } }),
  useOrganizationRole: () => undefined,
  useAuthRefresh: () => async () => {},
  useBugReportsEnabled: () => false,
});
// NOTE: only the links are under test here: no request for the pending count or the dependency notices.
await stubModule("@/client/lib/adminPendingUsers", {
  useAdminPendingUsers: () => 0,
});
await stubModule("@/client/pages/settings/AboutCreditSection", {
  AboutCreditSection: () => null,
});

const { SettingsAboutPage } = await import(
  "@/client/pages/settings/SettingsAboutPage"
);
const { AdminLayout } = await import("@/client/pages/admin/AdminLayout");

afterEach(() => cleanup());

describe("documentation links in Portuguese", () => {
  test("About opens the projects section with no language prefix", () => {
    const { container } = render(<SettingsAboutPage />);
    expect(
      container.querySelector('a[href="https://docs.fazer.ai/docs/projects"]'),
    ).not.toBeNull();
  });

  test("Admin opens the self-hosted guide with no language prefix", () => {
    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <Routes>
          <Route path="/admin" element={<AdminLayout />}>
            <Route path="*" element={<p>section</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const links = screen
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(links).toContain("https://docs.fazer.ai/docs/projects/self-hosted");
  });
});
