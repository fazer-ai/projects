/// <reference lib="dom" />

import { afterEach, expect, spyOn, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { useFramedSignIn } from "@/client/hooks/useFramedSignIn";
import { setPageOrganizationSlugForTests } from "@/client/lib/pageOrganization";

// NOTE: fazer-ai/projects#649 (Codex r7 on #771). The sign-in tab a frame opens is at the root, outside
// the page's router, so the way back names the page's organization; the server's own addresses stay
// as they are.

afterEach(() => setPageOrganizationSlugForTests(null));

function openedFor(redirectTo: string): string | undefined {
  const open = spyOn(window, "open").mockImplementation(() => null);
  try {
    const { result } = renderHook(() =>
      useFramedSignIn({ redirectTo, refresh: async () => {} }),
    );
    act(() => result.current.open());
    return open.mock.calls[0]?.[0] as string | undefined;
  } finally {
    open.mockRestore();
  }
}

test("the sign-in tab returns to the page's organization, and to a server address as it is", () => {
  setPageOrganizationSlugForTests("acme");
  expect(openedFor("/t/12")).toBe(
    `/login?redirect=${encodeURIComponent("/acme/t/12")}`,
  );
  expect(openedFor("/api/mcp/oauth/authorize?x=1")).toBe(
    `/login?redirect=${encodeURIComponent("/api/mcp/oauth/authorize?x=1")}`,
  );
});
