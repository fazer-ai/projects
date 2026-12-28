/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import {
  BugReportDetails,
  type BugReportView,
} from "@/client/components/BugReportDetails";
import { i18nWrapper } from "@/tests/utils/i18n";

// NOTE: #541. The stored report shows each fixed context item the panel sent, read the same way the
// panel showed it, and a report from before an item existed says it was not sent.

function report(context: BugReportView["context"]): BugReportView {
  return {
    id: "7",
    description: "Export hangs",
    context,
    attachments: [],
    server: {
      reporter: { id: "1", email: "ana@example.com", name: null },
      organization: { id: "1", slug: "organizacao", name: "Organização" },
      source: "web",
      mcpClient: null,
      status: "new",
      createdAt: "2026-11-06T12:00:00.000Z",
    },
    activity: {
      messages: 0,
      lastActivityAt: "2026-11-06T12:00:00.000Z",
      newReply: false,
      updated: false,
      lastUpdateAt: null,
      resolvedVersion: null,
      duplicateOf: null,
    },
  } as BugReportView;
}

function row(label: string) {
  const term = screen.getByText(label, { selector: "dt" });
  return within(term.parentElement as HTMLElement).getByRole("definition")
    .textContent;
}

describe("BugReportDetails", () => {
  afterEach(cleanup);

  // NOTE: Codex r3 on #1015. A report's images load as they come near the screen.
  test("the report's images load lazily", () => {
    render(
      <BugReportDetails
        report={{
          ...report({}),
          attachments: [
            {
              id: "3",
              filename: "screen.png",
              contentType: "image/png",
              size: 8,
              sha256: "ab",
            },
          ],
        }}
      />,
      { wrapper: i18nWrapper() },
    );
    const image = screen.getByAltText("screen.png");
    expect(image.getAttribute("loading")).toBe("lazy");
  });

  test("shows every fixed item as the panel showed it", () => {
    render(
      <BugReportDetails
        report={report({
          route: "/settings/profile",
          appVersion: "1.2.3",
          locale: "pt-BR",
          theme: { choice: "auto", resolved: "dark" },
          density: "comfortable",
          viewport: { width: 1280, height: 800, pixelRatio: 2 },
          displayMode: "standalone",
        })}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(row("Page")).toBe("/settings/profile");
    expect(row("Language")).toBe("pt-BR");
    expect(row("Theme")).toBe("Automatic → dark");
    expect(row("Density")).toBe("Comfortable");
    expect(row("Window")).toBe("1280 × 800 @2x");
    expect(row("Opened as")).toBe("Installed app");
  });

  test("a page no route matched reads as unknown, a theme chosen by hand as itself", () => {
    render(
      <BugReportDetails
        report={report({
          route: "(unknown)",
          theme: { choice: "light", resolved: "light" },
        })}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(row("Page")).toBe("(unknown)");
    expect(row("Theme")).toBe("Light");
  });

  test("a failed request reads as method, route pattern and status or how it failed, an old report's ids as they were", () => {
    render(
      <BugReportDetails
        report={report({
          errors: [
            {
              message: "TypeError: x",
              stack: ["at f (http://localhost/app.js:1:2)"],
              at: "2026-11-06T10:00:00.000Z",
            },
          ],
          requests: [
            {
              method: "GET",
              route: "/api/admin/users/:id/role",
              status: 500,
              id: "req-1",
            },
            { method: "POST", route: "(unknown)", failure: "timeout" },
            { method: "GET", route: "/api/auth/me", failure: "no_response" },
          ],
          requestIds: [{ id: "req-old", status: 502, path: "/api/x" }],
        })}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(
      screen.getByText("GET /api/admin/users/:id/role · 500 · req-1"),
    ).toBeTruthy();
    expect(screen.getByText("POST (unknown) · timed out")).toBeTruthy();
    expect(screen.getByText("GET /api/auth/me · no response")).toBeTruthy();
    expect(screen.getByText("req-old · 502 · /api/x")).toBeTruthy();
    expect(screen.getByText("Stack trace")).toBeTruthy();
    expect(screen.getByText("at f (http://localhost/app.js:1:2)")).toBeTruthy();
  });

  // NOTE: #556. The detail groups the recent errors as the panel did, so a report reads the same
  // before and after it is sent.
  test("the recent errors read under one heading with the count, each under its kind", () => {
    render(
      <BugReportDetails
        report={report({
          errors: [
            {
              message: "TypeError: x",
              stack: [],
              at: "2026-11-06T10:00:00.000Z",
            },
          ],
          requests: [
            { method: "GET", route: "/api/auth/me", status: 500, id: "req-1" },
          ],
          requestIds: [{ id: "req-old", status: 502 }],
        })}
      />,
      { wrapper: i18nWrapper() },
    );
    const term = screen.getByText("Recent errors (3)", { selector: "dt" });
    const value = within(term.parentElement as HTMLElement);
    expect(value.getAllByText("Exception")).toHaveLength(1);
    expect(value.getAllByText("Request")).toHaveLength(2);
    expect(
      screen.queryByText("Failed requests", { selector: "dt" }),
    ).toBeNull();
  });

  test("an item the report does not carry says it was not sent", () => {
    render(<BugReportDetails report={report({ route: "/" })} />, {
      wrapper: i18nWrapper(),
    });
    expect(row("Theme")).toBe("Not sent");
    expect(row("Window")).toBe("Not sent");
  });
});
