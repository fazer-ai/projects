import { describe, expect, test } from "bun:test";
import { signupOptions } from "@/client/lib/inviteSignup";
import { invitePath } from "@/shared/invites";

// NOTE: fazer-ai/projects#650. What the sign-in and sign-up screens offer on their way back to an
// invite: an invite admits its address with sign-up closed, the password form still needs mail.
describe("signupOptions", () => {
  const closed = {
    signupEnabled: false,
    passwordSignupEnabled: false,
    passwordResetEnabled: true,
    passwordLoginEnabled: true,
    accountVerification: "email" as const,
    setupRequired: false,
    providers: {},
  };
  const toInvite = invitePath("A".repeat(43));

  test("with sign-up closed, only the way back to an invite offers it, by password when there is mail", () => {
    expect(signupOptions(closed, "/")).toEqual({
      inviteToken: null,
      password: false,
      available: false,
    });
    expect(signupOptions(closed, toInvite)).toEqual({
      inviteToken: "A".repeat(43),
      password: true,
      available: true,
    });
  });

  test("an invite with no mail offers Google alone, and nothing without Google", () => {
    const noMail = { ...closed, passwordResetEnabled: false };
    expect(signupOptions(noMail, toInvite).available).toBe(false);
    expect(
      signupOptions(
        { ...noMail, providers: { google: { clientId: "x" } } },
        toInvite,
      ),
    ).toEqual({
      inviteToken: "A".repeat(43),
      password: false,
      available: true,
    });
  });

  // NOTE: fazer-ai/projects#1032. The self-hosted default: sign-up closed, verification off, no mail and
  // no Google. The invite's sign-up creates the account from the email and the password, so the form is
  // offered, and with password sign-in off it is not.
  test("with verification off an invite offers the password form without mail, never with passwords off", () => {
    const selfHosted = {
      ...closed,
      passwordResetEnabled: false,
      accountVerification: "admin" as const,
    };
    expect(signupOptions(selfHosted, toInvite)).toEqual({
      inviteToken: "A".repeat(43),
      password: true,
      available: true,
    });
    expect(
      signupOptions({ ...selfHosted, passwordLoginEnabled: false }, toInvite)
        .available,
    ).toBe(false);
  });

  test("before first-run setup an invite opens no password form", () => {
    expect(
      signupOptions({ ...closed, setupRequired: true }, toInvite).password,
    ).toBe(false);
  });
});
