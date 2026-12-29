/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#843. The banner over the app from 95% of the organization's storage, for its
// owners and admins, and what closing it means.
let role: string | null = "owner";
let slug = "acme";
await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useOrganizationRole: () => role,
  useSessionOrganization: () => ({ slug }),
});

const { StorageBanner } = await import("@/client/components/StorageBanner");
const { useHearsOfStorage } = await import("@/client/lib/organizationStorage");
const { announceStorageChanged } = await import("@/client/lib/storageChanged");

let used = 0;
let allowed: number | null = 1000;
let reads = 0;
let restore: () => void = () => {};

beforeEach(() => {
  role = "owner";
  slug = "acme";
  used = 960;
  allowed = 1000;
  reads = 0;
  localStorage.clear();
  restore = installFakeApi({
    "GET /api/v1/organization/storage": () => {
      reads++;
      return { usedBytes: used, allowedBytes: allowed };
    },
    "GET /api/v1/organization/community-card": () => ({ visible: false }),
  }).restore;
});
afterEach(() => {
  cleanup();
  restore();
});

function Offered() {
  return <p>{`offered=${useHearsOfStorage()}`}</p>;
}
const screenOf = () =>
  render(
    <MemoryRouter>
      <StorageBanner />
      <Offered />
    </MemoryRouter>,
  );
const banner = () =>
  screen.queryByRole("region", { name: "Organization storage" });
// NOTE: the use moved, and the tab reads it again.
async function moveTo(bytes: number) {
  await act(async () => {
    await Bun.sleep(5);
  });
  used = bytes;
  const before = reads;
  act(() => announceStorageChanged());
  await waitFor(() => expect(reads).toBe(before + 1));
  await act(async () => {
    await Bun.sleep(5);
  });
}

describe("StorageBanner", () => {
  test("from 95% it says the use in numbers, what happens at 100%, and leads to the usage and the trash", async () => {
    screenOf();
    await waitFor(() => expect(banner()).not.toBeNull());
    expect(banner()?.textContent).toContain(
      "almost full: 960 B of 1 KB in use. At 100%, new attachments are refused. Nothing is deleted.",
    );
    expect(
      screen.getByRole("link", { name: "See the usage" }).getAttribute("href"),
    ).toBe("/settings/usage");
    expect(
      screen.getByRole("link", { name: "Open the trash" }).getAttribute("href"),
    ).toBe("/lixeira");
    await moveTo(949);
    expect(banner()).toBeNull();
    await moveTo(1000);
    expect(banner()?.textContent).toContain(
      "storage is full: 1 KB of 1 KB in use. New attachments are refused until there is room. Nothing is deleted.",
    );
  });

  test("a member never sees it and never asks; an admin does", async () => {
    role = "member";
    screenOf();
    await act(async () => {
      await Bun.sleep(5);
    });
    expect(banner()).toBeNull();
    expect(reads).toBe(0);
    expect(screen.getByText("offered=false")).toBeTruthy();
    cleanup();
    role = "admin";
    screenOf();
    await waitFor(() => expect(banner()).not.toBeNull());
    expect(screen.getByText("offered=true")).toBeTruthy();
  });

  test("with no limit there is no banner and the notification is not offered", async () => {
    allowed = null;
    screenOf();
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      await Bun.sleep(5);
    });
    expect(banner()).toBeNull();
    expect(screen.getByText("offered=false")).toBeTruthy();
  });

  test("dismissed, it stays away in this browser until the storage is full", async () => {
    screenOf();
    await waitFor(() => expect(banner()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(banner()).toBeNull();
    cleanup();
    screenOf();
    await moveTo(970);
    expect(banner()).toBeNull();
    await moveTo(1000);
    expect(banner()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await moveTo(990);
    expect(banner()).toBeNull();
  });

  test("dismissed, it comes back after a fall under 95% and a new climb, and only for that organization", async () => {
    screenOf();
    await waitFor(() => expect(banner()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    cleanup();
    slug = "other";
    screenOf();
    await waitFor(() => expect(banner()).not.toBeNull());
    cleanup();
    slug = "acme";
    screenOf();
    await moveTo(940);
    await moveTo(960);
    expect(banner()).not.toBeNull();
  });
});
