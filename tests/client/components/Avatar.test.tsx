/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { Avatar, initialsOf, PersonAvatar } from "@/client/components/Avatar";

describe("Avatar", () => {
  afterEach(() => cleanup());

  test("initialsOf takes two words, or the first two letters of one", () => {
    expect(initialsOf("Ana Souza", "ana@example.com")).toBe("AS");
    expect(initialsOf(null, "ana@example.com")).toBe("AE");
    expect(initialsOf("   ", "bruno")).toBe("BR");
  });

  test("the account avatar shows initials on the accent tint, hidden from assistive technology", () => {
    const { container } = render(
      <Avatar name="Ana Souza" email="ana@example.com" />,
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el.textContent).toBe("AS");
    expect(el).toHaveAttribute("aria-hidden", "true");
    expect(el).toHaveClass("bg-accent-soft", "text-accent");
  });
});

describe("PersonAvatar", () => {
  afterEach(() => cleanup());

  test("an agent gets the bot glyph instead of initials", () => {
    const { container } = render(
      <PersonAvatar name="Kiri" handle="kiri" kind="AGENT" />,
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el.querySelector("svg")).not.toBeNull();
    expect(el.textContent).toBe("");
    expect(el).toHaveAttribute("data-kind", "AGENT");
  });

  test("a person keeps the initials of the name, or of the handle when there is no name", () => {
    const named = render(
      <PersonAvatar name="Ana Souza" handle="ana" kind="HUMAN" />,
    );
    expect(named.container.textContent).toBe("AS");
    expect(named.container.querySelector("svg")).toBeNull();
    cleanup();
    const unnamed = render(<PersonAvatar name={null} handle="joao.silva" />);
    expect(unnamed.container.textContent).toBe("JS");
  });

  test("its size comes from the scales, so it follows the density setting", () => {
    const { container } = render(
      <PersonAvatar name="Ana" handle="ana" size="xs" />,
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el).toHaveClass("h-5", "w-5", "text-2xs");
    expect(el.className).not.toMatch(/\[\d+px\]/);
  });
});

// NOTE: fazer-ai/projects#208. The picture is drawn over the initials, which stay while it loads
// and come back when it fails, so a dead URL never leaves a broken image on screen.
describe("an avatar with a picture", () => {
  afterEach(() => cleanup());

  const URL_A = "https://lh3.googleusercontent.com/a/ana=s96-c";
  const URL_B = "https://lh3.googleusercontent.com/a/ana-new=s96-c";

  test("draws the image with no referrer and an empty alt, the initials under it while it loads", () => {
    const { container } = render(
      <PersonAvatar
        name="Ana Souza"
        handle="ana"
        kind="HUMAN"
        avatarUrl={URL_A}
      />,
    );
    const el = container.firstElementChild as HTMLElement;
    const img = el.querySelector("img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe(URL_A);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("alt")).toBe("");
    expect(img).toHaveClass("opacity-0");
    expect(el.textContent).toBe("AS");
    expect(el).toHaveAttribute("aria-hidden", "true");
  });

  test("once loaded, the image shows and the initials go", () => {
    const { container } = render(
      <Avatar name="Ana Souza" email="ana@example.com" avatarUrl={URL_A} />,
    );
    const img = container.querySelector("img") as HTMLImageElement;
    fireEvent.load(img);
    expect(img).not.toHaveClass("opacity-0");
    expect(container.textContent).toBe("");
  });

  test("a picture that fails to load is dropped for the initials, never left broken", () => {
    const { container } = render(
      <PersonAvatar name="Ana Souza" handle="ana" avatarUrl={URL_A} />,
    );
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("AS");
  });

  test("a new URL starts over, even after the previous one failed", () => {
    const { container, rerender } = render(
      <Avatar name="Ana Souza" email="ana@example.com" avatarUrl={URL_A} />,
    );
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    rerender(
      <Avatar name="Ana Souza" email="ana@example.com" avatarUrl={URL_B} />,
    );
    const img = container.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(URL_B);
    expect(img).toHaveClass("opacity-0");
    expect(container.textContent).toBe("AS");
  });

  test("no URL draws the initials alone", () => {
    const { container } = render(
      <PersonAvatar name="Ana Souza" handle="ana" avatarUrl={null} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("AS");
  });

  // NOTE: fazer-ai/projects#208, part 2. The API hands an agent an avatarUrl only when its owner gave
  // it a photo; the glyph stays while it loads and comes back when it fails.
  test("an agent with a photo shows it over the bot glyph, and keeps the glyph when it fails", () => {
    const { container } = render(
      <PersonAvatar name="Kiri" handle="kiri" kind="AGENT" avatarUrl={URL_A} />,
    );
    const img = container.querySelector("img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    fireEvent.load(img);
    expect(container.querySelector("svg")).toBeNull();
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });

  test("an uploaded photo is asked at 64 px in a small avatar and at 256 px in a large one", () => {
    const photo = "/api/v1/photos/0b9a6f0e-6d0f-4d8e-9a43-1f0f6a1b2c3d";
    // NOTE: happy-dom's page is about:blank, where a path does not resolve and the image fails at
    // once; on the app's origin it resolves as it does in a browser.
    const happy = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    const before = window.location.href;
    happy.setURL("http://localhost:3000/settings/profile");
    try {
      const srcOf = (node: ReactElement) => {
        const { container } = render(node);
        const src = container.querySelector("img")?.getAttribute("src");
        cleanup();
        return src;
      };
      expect(
        srcOf(
          <PersonAvatar name="Ana" handle="ana" avatarUrl={photo} size="md" />,
        ),
      ).toBe(`${photo}?size=64`);
      expect(
        srcOf(
          <PersonAvatar name="Ana" handle="ana" avatarUrl={photo} size="lg" />,
        ),
      ).toBe(photo);
      expect(
        srcOf(<Avatar name="Ana" email="ana@x" avatarUrl={photo} size="sm" />),
      ).toBe(`${photo}?size=64`);
      // NOTE: a Google picture is drawn as it came.
      expect(
        srcOf(
          <PersonAvatar name="Ana" handle="ana" avatarUrl={URL_A} size="sm" />,
        ),
      ).toBe(URL_A);
    } finally {
      happy.setURL(before);
    }
  });
});

// NOTE: fazer-ai/projects#337. Two people's agents share the bot glyph, so the agent's avatar carries
// its owner's picture (or initials) in a round badge on the lower-right corner, outside the circle's
// clip, from `sm` up.
describe("an agent's owner badge", () => {
  afterEach(() => cleanup());

  const OWNER_URL = "https://lh3.googleusercontent.com/a/gabriel=s96-c";
  const gabriel = {
    name: "Gabriel Jablonski",
    handle: "gabriel",
    avatarUrl: OWNER_URL,
  };
  const badgeOf = (container: HTMLElement) =>
    container.querySelector<HTMLElement>("[data-owner-badge]");

  test("draws the owner's picture in a corner badge, the glyph still the main circle", () => {
    const { container } = render(
      <PersonAvatar
        name="Agente de Gabriel"
        handle="gabriel-agente"
        kind="AGENT"
        owner={gabriel}
      />,
    );
    const el = container.firstElementChild as HTMLElement;
    const badge = badgeOf(container) as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge).toHaveAttribute("data-owner-badge", "gabriel");
    expect(badge.parentElement).toBe(el);
    expect(badge).toHaveClass("absolute", "rounded-full");
    // NOTE: the ring is the surface's color: `--avatar-ring` when the surface sets it, else
    // `bg-secondary`.
    expect(badge).toHaveClass(
      "ring-[color:var(--avatar-ring,var(--color-bg-secondary))]",
      // NOTE: and its disc is `bg-hover` unless the surface hands it another fill.
      "bg-[color:var(--avatar-badge-fill,var(--color-bg-hover))]",
    );
    // NOTE: the glyph is the main circle, and the circle does not clip its badge.
    expect(el.querySelector(":scope > svg")).not.toBeNull();
    expect(el).not.toHaveClass("overflow-hidden");
    const img = badge.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(OWNER_URL);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("alt")).toBe("");
    expect(el).toHaveAttribute("aria-hidden", "true");
  });

  // NOTE: fazer-ai/projects#208 part 2. An owner who uploaded a photo shows it in the badge (the API's
  // `owner.avatarUrl` is the photo's route then), asked at its small size; an agent with a photo of
  // its own keeps it as the main circle, the owner's badge on top.
  test("an owner's uploaded photo is the badge, at 64 px, beside the agent's own photo", () => {
    const ownerPhoto = "/api/v1/photos/11111111-2222-4333-8444-555555555555";
    const agentPhoto = "/api/v1/photos/66666666-7777-4888-9999-000000000000";
    const happy = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    const before = window.location.href;
    happy.setURL("http://localhost:3000/t/1");
    try {
      const { container } = render(
        <PersonAvatar
          name="Agente de Gabriel"
          handle="gabriel-agente"
          kind="AGENT"
          avatarUrl={agentPhoto}
          owner={{ ...gabriel, avatarUrl: ownerPhoto }}
          size="md"
        />,
      );
      const el = container.firstElementChild as HTMLElement;
      const badge = badgeOf(container) as HTMLElement;
      expect(badge.querySelector("img")?.getAttribute("src")).toBe(
        `${ownerPhoto}?size=64`,
      );
      expect(el.querySelector(":scope > img")?.getAttribute("src")).toBe(
        `${agentPhoto}?size=64`,
      );
    } finally {
      happy.setURL(before);
    }
  });

  test("an owner with no picture shows initials, and a picture that fails falls back to them", () => {
    const noPicture = render(
      <PersonAvatar
        name="Agente"
        handle="gabriel-agente"
        kind="AGENT"
        owner={{ ...gabriel, avatarUrl: null }}
        size="lg"
      />,
    );
    const bare = badgeOf(noPicture.container) as HTMLElement;
    expect(bare.querySelector("img")).toBeNull();
    expect(bare.textContent).toBe("GJ");
    cleanup();

    const broken = render(
      <PersonAvatar
        name="Agente"
        handle="gabriel-agente"
        kind="AGENT"
        owner={gabriel}
        size="lg"
      />,
    );
    const badge = badgeOf(broken.container) as HTMLElement;
    expect(badge.textContent).toBe("GJ");
    fireEvent.error(badge.querySelector("img") as HTMLImageElement);
    expect(badge.querySelector("img")).toBeNull();
    expect(badge.textContent).toBe("GJ");
  });

  test("an owner with no name is read by the handle, two letters as on the owner's own avatar, at a smaller text", () => {
    const { container } = render(
      <PersonAvatar
        name="Agente"
        handle="lucas-agente"
        kind="AGENT"
        owner={{ name: null, handle: "lucas.moreira", avatarUrl: null }}
        size="md"
      />,
    );
    const badge = badgeOf(container);
    expect(badge?.textContent).toBe("LM");
    expect(badge).toHaveClass("text-[0.55em]");
  });

  test("shown from sm up and hidden at xs, where it would be unreadable", () => {
    for (const size of ["sm", "md", "lg"] as const) {
      const { container } = render(
        <PersonAvatar
          name="Agente"
          handle="gabriel-agente"
          kind="AGENT"
          owner={gabriel}
          size={size}
        />,
      );
      expect(badgeOf(container)).not.toBeNull();
      cleanup();
    }
    const { container } = render(
      <PersonAvatar
        name="Agente"
        handle="gabriel-agente"
        kind="AGENT"
        owner={gabriel}
        size="xs"
      />,
    );
    expect(badgeOf(container)).toBeNull();
  });

  test("a person never gets one, and a picture of their own stays clipped round", () => {
    const { container } = render(
      <PersonAvatar
        name="Ana Souza"
        handle="ana"
        kind="HUMAN"
        avatarUrl={OWNER_URL}
        owner={gabriel}
      />,
    );
    expect(badgeOf(container)).toBeNull();
    expect(container.firstElementChild).toHaveClass("overflow-hidden");
  });

  test("an agent with no owner known keeps the bare glyph", () => {
    const { container } = render(
      <PersonAvatar name="Kiri" handle="kiri" kind="AGENT" owner={null} />,
    );
    expect(badgeOf(container)).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });
});
