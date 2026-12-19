import { expect, test } from "bun:test";

// NOTE: fazer-ai/projects#1278. A test that moves the address without moving the entry, the way
// TaskPanel.test.tsx's markdown case puts it back to about:blank in its `finally`, on an entry the
// file started on at an http address (the file before left the address there). The next test's
// guard then pushed its sentinel at about:blank over an entry of another origin, and happy-dom
// answers that traversal with a navigation instead of a popstate, so the cleanup never lands.
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

test("moves the address off the entry it started on", () => {
  happyDom().setURL("http://127.0.0.1:9/inbox");
  window.history.replaceState(null, "");
  happyDom().setURL("about:blank");
  expect(window.location.href).toBe("about:blank");
});

test("the next test's cleanup traversal still lands with a popstate", async () => {
  window.history.pushState({ __unsavedBackGuard: true }, "");
  const landed = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1000);
    window.addEventListener(
      "popstate",
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );
  });
  window.history.back();
  expect(await landed).toBe(true);
});
