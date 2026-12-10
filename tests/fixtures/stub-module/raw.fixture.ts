import { mock, test } from "bun:test";

// NOTE: Run by tests/utils/stub-module.test.ts: a direct `mock.module` fails the file that makes it.
mock.module("react-i18next", () => ({}));

test("never reached", () => {});
