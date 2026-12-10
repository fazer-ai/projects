import { afterAll, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#347. What NavGuard.test.tsx leaves: a sentinel it delivered its own
// popstate for, over an entry of its router, and the address moved to about:blank afterwards.
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

afterAll(() => happyDom().setURL("about:blank"));

test("leaves a sentinel over an entry of another address", () => {
  happyDom().setURL("http://localhost:3000/minhas");
  window.history.pushState({ key: "page", idx: 1 }, "");
  window.history.pushState(
    { key: "page", idx: 1, __unsavedBackGuard: true },
    "",
  );
  expect(window.history.state).toMatchObject({ __unsavedBackGuard: true });
});
