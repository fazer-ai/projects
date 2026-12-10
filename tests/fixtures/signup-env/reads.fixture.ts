import { expect, test } from "bun:test";
import config from "@/config";

// NOTE: Run by tests/signup-env.test.ts, in a `bun test` process whose shell exports a signup policy
// (a value exported in the shell wins over `.env`, so this stands for any developer's `.env`).
test("the suite sees the default signup policy, whatever the developer configured", () => {
  expect(config.signupEnabled).toBe(false);
  expect(config.allowedSignupDomains).toEqual([]);
  expect(config.allowedSignupEmails).toEqual([]);
  expect(config.adminSignupDomains).toEqual([]);
  expect(config.adminSignupEmails).toEqual([]);
});
