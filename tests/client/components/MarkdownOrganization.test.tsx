/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { MarkdownView } from "@/client/components/MarkdownView";
import {
  rememberOrganizations,
  resetOrganizationDirectoryForTests,
  setPageOrganizationSlugForTests,
} from "@/client/lib/pageOrganization";

// NOTE: fazer-ai/projects#649. On a page of organization `acme` the router runs under `/acme`: a link
// the markdown keeps in the router still carries the slug in its own address (a new tab, a copied
// link), a link into another organization is a plain one, and an attachment opened in a new tab names
// the organization in its query.

afterEach(() => {
  cleanup();
  setPageOrganizationSlugForTests(null);
  resetOrganizationDirectoryForTests();
});

function renderIn(slug: string, markdown: string) {
  setPageOrganizationSlugForTests(slug);
  rememberOrganizations([
    { id: "1", slug: "org" },
    { id: "7", slug: "acme" },
  ]);
  render(
    <MemoryRouter>
      <MarkdownView markdown={markdown} />
    </MemoryRouter>,
  );
}

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

describe("markdown links inside an organization", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/acme/"));
  afterAll(() => happyDom().setURL("about:blank"));

  test("a link into this organization keeps its slug on the anchor", () => {
    renderIn("acme", "[the board](/acme/minhas/hoje)");
    expect(
      screen.getByRole("link", { name: "the board" }).getAttribute("href"),
    ).toBe("/acme/minhas/hoje");
  });

  test("a link into another organization stays as written", () => {
    renderIn("acme", "[their board](/outra/minhas)");
    expect(
      screen.getByRole("link", { name: "their board" }).getAttribute("href"),
    ).toBe("/outra/minhas");
  });

  test("an attachment chip names the organization in its query", () => {
    renderIn("acme", "[relatorio.pdf](/api/v1/attachments/4/content)");
    expect(
      screen.getByRole("link", { name: /relatorio\.pdf/ }).getAttribute("href"),
    ).toBe("/api/v1/attachments/4/content?org=acme");
  });
});
