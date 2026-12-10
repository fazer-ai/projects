import { describe, expect, test } from "bun:test";
import { stickyHeadingCls } from "@/client/components/board/stickyHeading";

describe("section headers", () => {
  // NOTE: a negative inset put the header above the scrollport's edge, cutting its title and
  // count; `top-0` keeps it whole, and the same-colored strip covers the padding gap above (R5).
  test("stick at top-0, never at a negative inset, opaque and with the strip over the gap", () => {
    const classes = stickyHeadingCls.split(/\s+/);
    expect(classes).toContain("sticky");
    expect(classes).toContain("top-0");
    expect(classes.some((c) => /^(md:)?-top-/.test(c))).toBe(false);
    expect(classes).toContain("bg-bg-secondary");
    expect(classes).toContain("before:bottom-full");
    expect(classes).toContain("before:bg-bg-secondary");
  });
});
