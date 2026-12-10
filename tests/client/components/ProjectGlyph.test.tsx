/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ProjectGlyph } from "@/client/components/projects/ProjectGlyph";

// NOTE: fazer-ai/projects#441. One glyph per project: its circle, its emoji or its image.

// NOTE: a relative image URL needs a page origin, or happy-dom fails it at once.
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
beforeEach(() => happyDom().setURL("http://localhost:3000/"));
afterAll(() => happyDom().setURL("about:blank"));
afterEach(cleanup);

const URL_ = "/api/v1/projects/2/icon/0b9a6f0e-6d0f-4d8e-9a43-1f0f6a1b2c3d";

describe("ProjectGlyph", () => {
  test("the circle in the project's color, the emoji as the system draws it", () => {
    const { container, rerender } = render(
      <ProjectGlyph project={{ color: "#2563eb", icon: { kind: "color" } }} />,
    );
    const glyph = container.querySelector<HTMLElement>("[data-project-glyph]");
    expect(glyph?.dataset.projectGlyph).toBe("color");
    expect(glyph?.getAttribute("aria-hidden")).toBe("true");
    rerender(
      <ProjectGlyph
        project={{ color: "#2563eb", icon: { kind: "emoji", emoji: "🚀" } }}
      />,
    );
    expect(container.textContent).toBe("🚀");
  });

  test("an image asks for the small rendition at the tree's size and the large one past it", () => {
    const project = {
      color: null,
      icon: { kind: "image" as const, url: URL_ },
    };
    const { container, rerender } = render(<ProjectGlyph project={project} />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      `${URL_}?size=64`,
    );
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("");
    rerender(<ProjectGlyph project={project} size="lg" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(URL_);
  });

  test("an image that does not load falls back to the circle", () => {
    const { container } = render(
      <ProjectGlyph
        project={{ color: "#16a34a", icon: { kind: "image", url: URL_ } }}
      />,
    );
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(
      container.querySelector<HTMLElement>("[data-project-glyph]")?.dataset
        .projectGlyph,
    ).toBe("color");
  });
});
