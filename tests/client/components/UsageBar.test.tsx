/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());
const { UsageBar } = await import("@/client/components/UsageBar");

afterEach(cleanup);

function bar(used: number, storage: boolean) {
  cleanup();
  render(
    <UsageBar
      label="Storage"
      used={used}
      allowed={1000}
      text={`${used} of 1000`}
      storage={storage}
    />,
  );
  const progress = screen.getByRole("progressbar", { name: "Storage" });
  const tone = ["bg-error", "bg-warning-solid", "bg-accent-solid"].filter(
    (each) => progress.firstElementChild?.classList.contains(each),
  );
  return { tone, now: progress.getAttribute("aria-valuenow") };
}

// NOTE: fazer-ai/projects#843.
describe("UsageBar", () => {
  test("the storage turns to the warning at 80% and to the error at 95%, on the exact byte", () => {
    expect(bar(799, true)).toEqual({ tone: ["bg-accent-solid"], now: "79" });
    expect(bar(800, true)).toEqual({ tone: ["bg-warning-solid"], now: "80" });
    expect(bar(949, true)).toEqual({ tone: ["bg-warning-solid"], now: "94" });
    expect(bar(950, true)).toEqual({ tone: ["bg-error"], now: "95" });
    expect(bar(1200, true)).toEqual({ tone: ["bg-error"], now: "100" });
  });

  test("any other limit takes the warning only past it", () => {
    expect(bar(1000, false).tone).toEqual(["bg-accent-solid"]);
    expect(bar(1001, false).tone).toEqual(["bg-warning-solid"]);
  });
});
