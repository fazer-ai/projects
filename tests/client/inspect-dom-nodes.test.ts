import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#118. A failed assertion prints what it compared, and Bun printed a
// happy-dom node by walking everything it reaches: its document and window. One button came out as
// 5 MB, and a `waitFor` retrying a failed `expect(document.activeElement).toBe(...)` over a mounted
// board took the process past 10 GB. The preload (`tests/happy-dom.ts`) prints a node as its type
// and the start of its markup.
describe("a DOM node prints small", () => {
  test("an element prints as its type and the start of its markup", () => {
    const button = document.createElement("button");
    button.setAttribute("aria-label", "Actions for Pagar o DAS");
    document.body.append(button);
    const printed = Bun.inspect(button);
    expect(printed).toBe(
      'HTMLButtonElement <button aria-label="Actions for Pagar o DAS">',
    );
    button.remove();
  });

  test("a large element and a long text are cut, and a failed comparison of two elements stays short", () => {
    const list = document.createElement("ul");
    for (let i = 0; i < 500; i++) {
      const item = document.createElement("li");
      item.textContent = `Task ${i}`;
      list.append(item);
    }
    document.body.append(list);
    expect(Bun.inspect(list).length).toBeLessThan(300);
    const wide = document.createElement("div");
    wide.setAttribute("data-long", "y".repeat(10_000));
    expect(Bun.inspect(wide).length).toBeLessThan(300);
    expect(
      Bun.inspect(document.createTextNode("x".repeat(10_000))).length,
    ).toBeLessThan(300);
    let message = "";
    try {
      expect(list.firstElementChild).toBe(list.lastElementChild);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Task 0");
    expect(message.length).toBeLessThan(2000);
    list.remove();
  });
});
