/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { type ProFeature, ProGate } from "@/client/components";
import { PRO_INFO_URL } from "@/shared/edition";

afterEach(() => {
  cleanup();
});

describe("ProGate", () => {
  test("names the feature it stands in for and links to the Pro in a new tab", () => {
    render(<ProGate feature="domainJoin" />);
    const region = screen.getByRole("region", {
      name: "Automatic entry by e-mail domain",
    });
    expect(region.textContent).toContain("Available in the Pro edition.");
    const link = screen.getByRole("link", { name: "See the Pro edition" });
    expect(link.getAttribute("href")).toBe(PRO_INFO_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("each feature carries its own copy", () => {
    const { rerender } = render(<ProGate feature="guest" />);
    expect(
      screen.getByRole("region", { name: "Read-only guests" }),
    ).toBeTruthy();
    rerender(<ProGate feature="auditExport" />);
    expect(
      screen.getByRole("region", { name: "Exportable audit log" }),
    ).toBeTruthy();
    expect(screen.queryByText("Read-only guests")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1072. Outgoing webhooks ship in the Free (tooling/derivation/catalog.md),
  // so no Free screen may draw a Pro gate for them: `bun run build-check` fails if the union takes
  // `webhooks` back.
  test("outgoing webhooks are not a Pro feature", () => {
    // @ts-expect-error webhooks left the ProFeature union
    const webhooks: ProFeature = "webhooks";
    const features: ProFeature[] = [
      "guest",
      "domainJoin",
      "auditExport",
      "projectRoles",
    ];
    expect(features).not.toContain(webhooks);
  });
});
