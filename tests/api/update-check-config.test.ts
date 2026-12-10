import { describe, expect, test } from "bun:test";
import { parseUpdateCheckUrl } from "@/config";

describe("UPDATE_CHECK_URL", () => {
  test("empty or unset turns the check off", () => {
    expect(parseUpdateCheckUrl(undefined)).toBe("");
    expect(parseUpdateCheckUrl("")).toBe("");
    expect(parseUpdateCheckUrl("   ")).toBe("");
  });

  // NOTE: fazer-ai/projects#951. A Free or Pro tree ships its source as the default, so an install
  // that never names the variable has the notice on; naming it empty is how an operator turns it off.
  test("unset takes the edition's default, and an explicit empty still turns it off", () => {
    const hub =
      "https://app.fazer.ai/api/latest-version?instance_type=projects&edition=pro";
    expect(parseUpdateCheckUrl(undefined, hub)).toBe(hub);
    expect(parseUpdateCheckUrl("", hub)).toBe("");
    expect(parseUpdateCheckUrl("  ", hub)).toBe("");
    expect(parseUpdateCheckUrl("http://10.0.0.2/latest.json", hub)).toBe(
      "http://10.0.0.2/latest.json",
    );
  });

  test("takes an absolute http(s) URL as is", () => {
    expect(
      parseUpdateCheckUrl(" https://app.example.com/api/latest?x=1 "),
    ).toBe("https://app.example.com/api/latest?x=1");
    expect(parseUpdateCheckUrl("http://10.0.0.2/latest.json")).toBe(
      "http://10.0.0.2/latest.json",
    );
  });

  test("refuses to boot on anything else, naming the variable", () => {
    for (const raw of ["app.example.com/latest", "ftp://x/latest", "/latest"]) {
      expect(() => parseUpdateCheckUrl(raw)).toThrow("UPDATE_CHECK_URL");
    }
  });

  // NOTE: Codex r1 on #744. A mistyped private URL carries its credential, and this error reaches
  // the boot log before the config's masking does.
  test("the refusal never repeats the value", () => {
    expect(() =>
      parseUpdateCheckUrl("htps://releases.example.com/latest?token=s3cr3t"),
    ).toThrow(/^(?!.*s3cr3t).*UPDATE_CHECK_URL/);
  });
});
