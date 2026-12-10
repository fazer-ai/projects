/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { LegalLinks, SignupConsent } from "@/client/components/LegalLinks";
import ptBR from "@/client/locales/pt-BR.json";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";

const TERMS = "https://fazer.ai/termos-projects";
const PRIVACY = "https://fazer.ai/privacidade";

function link(name: string) {
  return screen.getByRole("link", { name }) as HTMLAnchorElement;
}

function expectNewTab(anchor: HTMLAnchorElement, href: string) {
  expect(anchor.getAttribute("href")).toBe(href);
  expect(anchor.getAttribute("target")).toBe("_blank");
  expect(anchor.getAttribute("rel")).toContain("noopener");
}

describe("SignupConsent (fazer-ai/projects#861)", () => {
  afterEach(cleanup);

  test("with both set, one sentence carries both links, each opening its page in a new tab", () => {
    const { container } = render(
      withI18n(
        <SignupConsent legal={{ termsUrl: TERMS, privacyUrl: PRIVACY }} />,
      ),
    );
    expect(container.textContent).toBe(
      "By creating an account, you agree to the Terms of Use and the Privacy Policy.",
    );
    expectNewTab(link("Terms of Use"), TERMS);
    expectNewTab(link("Privacy Policy"), PRIVACY);
  });

  test("the pt-BR catalog words the sentence and the links", () => {
    const i18n = createTestI18n("pt-BR", {
      "pt-BR": { translation: ptBR },
    });
    const { container } = render(
      withI18n(
        <SignupConsent legal={{ termsUrl: TERMS, privacyUrl: PRIVACY }} />,
        i18n,
      ),
    );
    expect(container.textContent).toBe(
      "Ao criar a conta, você concorda com os Termos de Uso e a Política de Privacidade.",
    );
    expectNewTab(link("Termos de Uso"), TERMS);
    expectNewTab(link("Política de Privacidade"), PRIVACY);
  });

  test("with one set, the sentence names only that one", () => {
    const { container } = render(
      withI18n(<SignupConsent legal={{ termsUrl: TERMS, privacyUrl: null }} />),
    );
    expect(container.textContent).toBe(
      "By creating an account, you agree to the Terms of Use.",
    );
    expect(screen.getAllByRole("link")).toHaveLength(1);
    cleanup();
    render(
      withI18n(
        <SignupConsent legal={{ termsUrl: null, privacyUrl: PRIVACY }} />,
      ),
    );
    expectNewTab(link("Privacy Policy"), PRIVACY);
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  test("with neither set, or before /auth/me answers, nothing is drawn", () => {
    const none = render(
      withI18n(<SignupConsent legal={{ termsUrl: null, privacyUrl: null }} />),
    );
    expect(none.container.innerHTML).toBe("");
    cleanup();
    const unknown = render(withI18n(<SignupConsent legal={undefined} />));
    expect(unknown.container.innerHTML).toBe("");
  });
});

describe("LegalLinks (fazer-ai/projects#861)", () => {
  afterEach(cleanup);

  test("draws each link that is set, and nothing with neither", () => {
    render(
      withI18n(<LegalLinks legal={{ termsUrl: TERMS, privacyUrl: PRIVACY }} />),
    );
    expectNewTab(link("Terms of Use"), TERMS);
    expectNewTab(link("Privacy Policy"), PRIVACY);
    cleanup();
    render(
      withI18n(<LegalLinks legal={{ termsUrl: null, privacyUrl: PRIVACY }} />),
    );
    expect(screen.queryByRole("link", { name: "Terms of Use" })).toBeNull();
    expectNewTab(link("Privacy Policy"), PRIVACY);
    cleanup();
    const none = render(
      withI18n(<LegalLinks legal={{ termsUrl: null, privacyUrl: null }} />),
    );
    expect(none.container.innerHTML).toBe("");
  });
});
