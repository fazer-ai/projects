import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { type Location, Router } from "react-router";
import { useDeepLink } from "@/client/lib/deepLink";

// NOTE: Codex r4 on #356. A bare `#c-10` link in a comment is a native navigation, so its entry has
// no router key of its own: it keeps `default`, the key of the entry it left. An entry is its key and
// its fragment, or the new place reads as already resolved and is never brought into view.

afterEach(cleanup);

const at = (hash: string): Location => ({
  pathname: "/t/1",
  search: "",
  hash,
  state: null,
  key: "default",
});

let seen: ReturnType<typeof useDeepLink> | null = null;
function Probe() {
  seen = useDeepLink();
  return null;
}

const navigator = {
  createHref: () => "",
  go: () => {},
  push: () => {},
  replace: () => {},
};

describe("useDeepLink entries (fazer-ai/projects#340)", () => {
  test("a new fragment on the same router key is a new request after the last was resolved", () => {
    const view = render(
      <Router location={at("#c-9")} navigator={navigator}>
        <Probe />
      </Router>,
    );
    expect(seen?.request?.target).toEqual({ kind: "comment", commentId: "9" });
    act(() => seen?.resolve(seen.request?.key as string));
    expect(seen?.request).toBeNull();
    view.rerender(
      <Router location={at("#c-10")} navigator={navigator}>
        <Probe />
      </Router>,
    );
    expect(seen?.request?.target).toEqual({
      kind: "comment",
      commentId: "10",
    });
  });

  test("a footnote's anchor is no request at all", () => {
    render(
      <Router location={at("#user-content-fn-1")} navigator={navigator}>
        <Probe />
      </Router>,
    );
    expect(seen?.request).toBeNull();
  });
});
