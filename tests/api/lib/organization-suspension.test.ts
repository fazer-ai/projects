import { afterEach, expect, test } from "bun:test";
import {
  mockOrganizationFindUnique,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { isOrganizationSuspended } = await import(
  "@/api/lib/organization-suspension"
);

afterEach(() => {
  mockOrganizationFindUnique.mockImplementation(() =>
    Promise.resolve({ slug: "org" }),
  );
});

// NOTE: fazer-ai/projects#887 (Codex r17 and r18 on #895). The suspension read fails closed: a row the
// system client cannot see (a pool left on the app role) is refused with a retryable 503, never read as
// active and never as a suspension, which would make the page drop its offline copy.
test("an organization row the suspension read cannot see is a retryable refusal, not a suspension", async () => {
  mockOrganizationFindUnique.mockImplementation(() => Promise.resolve(null));
  await expect(isOrganizationSuspended(2n)).rejects.toMatchObject({
    name: "ServiceUnavailableError",
  });
  mockOrganizationFindUnique.mockImplementation(() =>
    Promise.resolve({ suspendedAt: null }),
  );
  expect(await isOrganizationSuspended(2n)).toBe(false);
  mockOrganizationFindUnique.mockImplementation(() =>
    Promise.resolve({ suspendedAt: new Date() }),
  );
  expect(await isOrganizationSuspended(2n)).toBe(true);
});
