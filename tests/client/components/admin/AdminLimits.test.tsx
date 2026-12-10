/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { AdminLimits } = await import("@/client/components/admin/AdminLimits");

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function serve(limits: unknown) {
  restore = installFakeApi({ "GET /api/admin/limits": () => limits }).restore;
  render(<AdminLimits />);
}

// NOTE: fazer-ai/projects#694. The operator reads the limits where the rest of the instance is
// managed: the storage ceiling of an organization and the agents per person, with the variable that
// sets each one, since both are changed in the environment and not here.
// NOTE: fazer-ai/projects#818. And the bytes the whole instance holds, with no list per organization.
describe("AdminLimits", () => {
  // NOTE: fazer-ai/projects#861. The terms of use and privacy policy links, read only, each with its
  // variable, "Not set" when empty.
  test("shows TERMS_URL and PRIVACY_URL with their values, or that they are not set", async () => {
    serve({
      attachmentsConfigured: false,
      legal: {
        terms: {
          variable: "TERMS_URL",
          url: "https://fazer.ai/termos-projects",
        },
        privacy: { variable: "PRIVACY_URL", url: null },
      },
      agentsPerPerson: { variable: "AGENTS_PER_PERSON_MAX", value: 4 },
      requestBudget: {
        variable: "AGENT_REQUESTS_PER_MIN_PER_PERSON",
        perMinute: null,
      },
      storage: {
        variable: "ATTACHMENTS_ORG_MAX_BYTES",
        allowedBytes: null,
        storedBytes: 0,
      },
    });
    expect(await screen.findByText("TERMS_URL")).toBeInTheDocument();
    expect(
      screen.getByText("https://fazer.ai/termos-projects"),
    ).toBeInTheDocument();
    expect(screen.getByText("PRIVACY_URL")).toBeInTheDocument();
    expect(screen.getAllByText("Not set").length).toBeGreaterThan(0);
  });

  test("names both variables with their values, and the instance's total in powers of 1000", async () => {
    serve({
      attachmentsConfigured: true,
      agentsPerPerson: { variable: "AGENTS_PER_PERSON_MAX", value: 4 },
      requestBudget: {
        variable: "AGENT_REQUESTS_PER_MIN_PER_PERSON",
        perMinute: 300,
      },
      storage: {
        variable: "ATTACHMENTS_ORG_MAX_BYTES",
        allowedBytes: 1000,
        storedBytes: 2_500_000_000,
      },
    });
    expect(
      await screen.findByText("AGENTS_PER_PERSON_MAX"),
    ).toBeInTheDocument();
    expect(screen.getByText("ATTACHMENTS_ORG_MAX_BYTES")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    // NOTE: fazer-ai/projects#697 and #804. The request budget per person, read only like the others.
    expect(
      screen.getByText("AGENT_REQUESTS_PER_MIN_PER_PERSON"),
    ).toBeInTheDocument();
    expect(screen.getByText("300 per minute")).toBeInTheDocument();
    expect(screen.getByText("API requests per person")).toBeInTheDocument();
    // NOTE: what each variable means, on the tile: the agents counted (as holdAgentRoom counts them)
    // and the unit and empty value of the storage ceiling.
    expect(
      screen.getByText(
        /the default agent included\. Deactivated agents do not count/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/In bytes; empty means no ceiling/),
    ).toBeInTheDocument();
    // NOTE: powers of 1000, so the 1000 bytes of the variable read "1 KB", with the raw count beside
    // the variable's name.
    expect(screen.getByText("1 KB")).toBeInTheDocument();
    expect(screen.getByText("1,000 bytes")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Stored on this instance, all organizations together: 2.5 GB",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  test("with no ceiling and attachments off, says both and shows no total", async () => {
    serve({
      attachmentsConfigured: false,
      agentsPerPerson: { variable: "AGENTS_PER_PERSON_MAX", value: 10 },
      requestBudget: {
        variable: "AGENT_REQUESTS_PER_MIN_PER_PERSON",
        perMinute: null,
      },
      storage: {
        variable: "ATTACHMENTS_ORG_MAX_BYTES",
        allowedBytes: null,
        storedBytes: 0,
      },
    });
    expect(await screen.findByText("No ceiling")).toBeInTheDocument();
    expect(screen.getByText("No budget")).toBeInTheDocument();
    expect(screen.queryByText(/ bytes$/)).toBeNull();
    expect(screen.queryByText(/Stored on this instance/)).toBeNull();
    expect(
      screen.getByText(/File attachments are not configured/),
    ).toBeInTheDocument();
  });

  // NOTE: during a rollout an older replica answers with the per-organization list and no total.
  test("a limits response from before the total renders without one", async () => {
    serve({
      attachmentsConfigured: true,
      agentsPerPerson: { variable: "AGENTS_PER_PERSON_MAX", value: 10 },
      storage: { variable: "ATTACHMENTS_ORG_MAX_BYTES", allowedBytes: null },
      organizations: [{ id: "1", name: "Org", slug: "org", storedBytes: 5 }],
    });
    expect(
      await screen.findByText("AGENTS_PER_PERSON_MAX"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Stored on this instance/)).toBeNull();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  // NOTE: fazer-ai/projects#697 (Codex r5 on #787). A replica from before the budget answers without
  // `requestBudget` during a rolling deploy; the card is left out and the page still draws.
  test("an answer with no request budget leaves its card out and draws the rest", async () => {
    serve({
      attachmentsConfigured: true,
      agentsPerPerson: { variable: "AGENTS_PER_PERSON_MAX", value: 4 },
      storage: {
        variable: "ATTACHMENTS_ORG_MAX_BYTES",
        allowedBytes: null,
        storedBytes: 0,
      },
    });
    expect(
      await screen.findByText("AGENTS_PER_PERSON_MAX"),
    ).toBeInTheDocument();
    expect(screen.queryByText("AGENT_REQUESTS_PER_MIN_PER_PERSON")).toBeNull();
  });
});
