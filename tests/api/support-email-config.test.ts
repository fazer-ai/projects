import { describe, expect, test } from "bun:test";
import { parseSupportEmail } from "@/config";

// NOTE: fazer-ai/projects#887 (Codex r2 on #895). SUPPORT_EMAIL reaches the suspension notice as a
// `mailto:` link, so it is one plain mailbox: anything a URL reads as a query or a fragment would send
// the mail somewhere else than the address shown, and fails the boot by the variable's name.
describe("SUPPORT_EMAIL", () => {
  test("empty is no address, and one mailbox is kept as written", () => {
    expect(parseSupportEmail(undefined)).toBeNull();
    expect(parseSupportEmail("  ")).toBeNull();
    expect(parseSupportEmail(" suporte@example.com ")).toBe(
      "suporte@example.com",
    );
    expect(parseSupportEmail("suporte.cloud@example.com")).toBe(
      "suporte.cloud@example.com",
    );
    expect(parseSupportEmail("help+cloud@mail.example.org")).toBe(
      "help+cloud@mail.example.org",
    );
  });

  test("a value a mailto link would read differently is refused", () => {
    for (const value of [
      "help@example.com?subject=Support",
      "help#team@example.com",
      "help%40x@example.com",
      "help@example.com/x",
      "a@example.com, c@example.org",
      "help@localhost",
      // NOTE: Codex r3 on #895. A dot only between the parts of the local part.
      "help..desk@example.com",
      ".help@example.com",
      "help.@example.com",
      "not-an-address",
    ])
      expect(() => parseSupportEmail(value)).toThrow("SUPPORT_EMAIL");
  });
});
