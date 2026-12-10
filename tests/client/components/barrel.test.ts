/// <reference lib="dom" />

import { describe, expect, test } from "bun:test";
import * as barrel from "@/client/components";

// The docs tell a modal body to reach for these from "@/client/components", and
// nothing else in the repo imports them yet, so a dropped re-export would type-
// check clean and only fail for whoever followed the documentation.
describe("components barrel", () => {
  test("exports the modal hooks the docs point at", () => {
    expect(typeof barrel.useRequestClose).toBe("function");
    expect(typeof barrel.useUnsavedChanges).toBe("function");
    expect(typeof barrel.useModalController).toBe("function");
  });
});
