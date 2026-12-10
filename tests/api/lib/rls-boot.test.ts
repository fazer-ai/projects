import { expect, test } from "bun:test";
import { checkRlsRole, rlsBootVerdict } from "@/api/lib/rls-boot";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.1). What the boot does with the app's
// own connection: bound, it starts; bypassing, it refuses only where another organization could be
// reached (production with more than one), unless the operator accepted the bypass; anywhere else it
// starts and says so.
test("a bypassing connection is refused only in production with more than one organization, and the override lets it start", () => {
  const verdict = (over: Partial<Parameters<typeof rlsBootVerdict>[0]>) =>
    rlsBootVerdict({
      bypasses: true,
      production: true,
      multiOrganization: true,
      bypassAccepted: false,
      ...over,
    });
  expect(verdict({})).toBe("refuse");
  expect(verdict({ bypassAccepted: true })).toBe("bypass_accepted");
  expect(verdict({ multiOrganization: false })).toBe("warn");
  expect(verdict({ production: false })).toBe("warn");
  expect(verdict({ bypasses: false })).toBe("bound");
  expect(verdict({ bypasses: false, bypassAccepted: true })).toBe("bound");
});

test("the boot reads the role from its own connection, and an unreadable answer counts as bypassing", async () => {
  const options = {
    production: true,
    multiOrganization: true,
    bypassAccepted: false,
  };
  expect(await checkRlsRole(async () => [{ bypasses: false }], options)).toBe(
    "bound",
  );
  expect(await checkRlsRole(async () => [{ bypasses: true }], options)).toBe(
    "refuse",
  );
  expect(await checkRlsRole(async () => [], options)).toBe("refuse");
});

// NOTE: Codex r4 on #747. The smoke runs and a boot during a database outage start the app with a
// database that does not answer: the check must not throw out of the boot, and it decides as for a
// bypassing role.
test("a database that does not answer at boot starts the app with one organization and is refused with more", async () => {
  const down = async (): Promise<Array<{ bypasses: boolean }>> => {
    throw new Error("connect ECONNREFUSED");
  };
  expect(
    await checkRlsRole(down, {
      production: true,
      multiOrganization: false,
      bypassAccepted: false,
    }),
  ).toBe("warn");
  expect(
    await checkRlsRole(down, {
      production: false,
      multiOrganization: true,
      bypassAccepted: false,
    }),
  ).toBe("warn");
  expect(
    await checkRlsRole(down, {
      production: true,
      multiOrganization: true,
      bypassAccepted: false,
    }),
  ).toBe("refuse");
  // NOTE: Codex r5 on #747: one that takes the connection and never answers is the same, past the
  // check's deadline.
  const paused = () => new Promise<Array<{ bypasses: boolean }>>(() => {});
  expect(
    await checkRlsRole(paused, {
      production: true,
      multiOrganization: false,
      bypassAccepted: false,
      timeoutMs: 10,
    }),
  ).toBe("warn");
  expect(
    await checkRlsRole(paused, {
      production: true,
      multiOrganization: true,
      bypassAccepted: false,
      timeoutMs: 10,
    }),
  ).toBe("refuse");
});
