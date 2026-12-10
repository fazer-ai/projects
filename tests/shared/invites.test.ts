import { describe, expect, test } from "bun:test";
import {
  invitePath,
  inviteTokenOfPath,
  maskEmail,
  redactInviteTokens,
} from "@/shared/invites";

// NOTE: fazer-ai/projects#650. The token a sign-in screen sends along is read off the address it goes
// back to, and only an invite's page with a token of the right shape names one: anything else would
// send a sign-up a value the server refuses, or worse, treat any destination as an invite.
describe("inviteTokenOfPath", () => {
  // NOTE: every character the shape allows, built so it reads as what it is, a made-up value.
  const token = `${"a".repeat(10)}${"Z".repeat(10)}${"7".repeat(10)}_-${"q".repeat(11)}`;

  test("reads the token of an invite's page, with or without a query after it", () => {
    expect(inviteTokenOfPath(invitePath(token))).toBe(token);
    expect(inviteTokenOfPath(`${invitePath(token)}?x=1`)).toBe(token);
  });

  test("is null for any other destination or a token out of shape", () => {
    expect(inviteTokenOfPath("/")).toBeNull();
    expect(inviteTokenOfPath(null)).toBeNull();
    expect(inviteTokenOfPath(`/t${invitePath(token)}`)).toBeNull();
    expect(inviteTokenOfPath(invitePath(token.slice(1)))).toBeNull();
    expect(inviteTokenOfPath(invitePath(`${token}a`))).toBeNull();
    expect(inviteTokenOfPath(invitePath(`${token.slice(1)}.`))).toBeNull();
  });
});

describe("maskEmail", () => {
  test("keeps the first character of the address and its whole domain", () => {
    expect(maskEmail("ana.souza@cliente.example")).toBe("a***@cliente.example");
    expect(maskEmail("x@example.com")).toBe("x***@example.com");
  });

  test("never echoes something that is not an address", () => {
    expect(maskEmail("@example.com")).toBe("***");
    expect(maskEmail("semarroba")).toBe("***");
  });
});

describe("redactInviteTokens", () => {
  const token = `${"b".repeat(21)}-${"Y".repeat(21)}`;

  test("replaces the token in the page's path, the API's, and an encoded redirect", () => {
    expect(redactInviteTokens(`http://h/convite/${token}`)).toBe(
      "http://h/convite/[token]",
    );
    expect(redactInviteTokens(`/api/auth/invites/${token}/accept`)).toBe(
      "/api/auth/invites/[token]/accept",
    );
    expect(
      redactInviteTokens(
        `/login?redirect=${encodeURIComponent(`/convite/${token}`)}&x=1`,
      ),
    ).toBe("/login?redirect=/convite/[token]&x=1");
  });

  // NOTE: every spelling the router or the page decodes and still opens the invite with.
  test("replaces the token however the address spells it", () => {
    const encoded = `%41${token.slice(1)}`;
    for (const address of [
      `/api/auth/invites/${encoded}/accept`,
      `/%63onvite/${token}`,
      `/CONVITE/${token}`,
      `/login?redirect=${encodeURIComponent(`/%63onvite/${encoded}`)}`,
    ]) {
      const redacted = redactInviteTokens(address);
      expect(redacted).toContain("[token]");
      expect(redacted).not.toContain(token.slice(1));
    }
  });

  test("leaves any other address as it is, escapes included", () => {
    expect(redactInviteTokens(`/t/${token}?q=a%20b`)).toBe(
      `/t/${token}?q=a%20b`,
    );
  });
});
