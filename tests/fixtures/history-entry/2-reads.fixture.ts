import { expect, test } from "bun:test";

// NOTE: fazer-ai/projects#347. The next file starts on a plain entry, and a guard's cleanup
// traversal from its own sentinel lands back on it with a popstate.
test("starts on a plain entry that a cleanup traversal lands on", async () => {
  const start = window.history.state;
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
  expect({ start, landed: await landed }).toEqual({
    start: null,
    landed: true,
  });
});
