import { Bot } from "lucide-react";
import { type ReactNode, useState } from "react";
import { avatarSrc } from "@/client/lib/photos";
import { cn } from "@/client/lib/utils";

// NOTE: sizes come from the spacing and text scales, so an avatar follows the density setting like
// the text next to it.
const SIZES = {
  xs: "h-5 w-5 text-2xs [&_svg]:size-3",
  sm: "h-6 w-6 text-2xs [&_svg]:size-3.5",
  md: "h-8 w-8 text-xs [&_svg]:size-4",
  lg: "h-14 w-14 text-lg [&_svg]:size-7",
};

export type AvatarSize = keyof typeof SIZES;

export function initialsOf(
  name: string | null | undefined,
  email: string,
): string {
  const source = name?.trim() || email;
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  const letters =
    parts.length >= 2
      ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`
      : source.slice(0, 2);
  return letters.toUpperCase();
}

// NOTE: fazer-ai/projects#208. The picture over the initials: the initials stay on screen while
// the image loads and come back for good when it fails, so a dead URL never shows a broken image.
// The state is keyed by the URL it was reached for, so a new URL starts over as "loading".
// `no-referrer` keeps the app's URLs out of the picture host's logs. The alt is empty: every avatar
// sits next to the name it stands for.
// NOTE: part 2: an uploaded photo is asked at 64 px for every size but `lg`.
function AvatarFace({
  avatarUrl,
  fallback,
  size,
}: {
  avatarUrl: string | null | undefined;
  fallback: ReactNode;
  size: AvatarSize;
}) {
  const [settled, setSettled] = useState<{ src: string; ok: boolean } | null>(
    null,
  );
  if (!avatarUrl) return fallback;
  const src = avatarSrc(avatarUrl, size !== "lg");
  const status =
    settled?.src === src ? (settled.ok ? "loaded" : "failed") : "loading";
  return (
    <>
      {status !== "loaded" && fallback}
      {status !== "failed" && (
        <img
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          decoding="async"
          draggable={false}
          onLoad={() => setSettled({ src, ok: true })}
          onError={() => setSettled({ src, ok: false })}
          className={cn(
            "absolute inset-0 size-full rounded-full object-cover",
            {
              "opacity-0": status === "loading",
            },
          )}
        />
      )}
    </>
  );
}

// NOTE: the signed-in account (user menu, Settings): the person's picture, or initials on the
// accent tint. Decorative: whatever sits next to it carries the person's name, so it is
// aria-hidden.
export function Avatar({
  name,
  email,
  avatarUrl,
  size = "md",
  className,
}: {
  name?: string | null;
  email: string;
  avatarUrl?: string | null;
  size?: AvatarSize;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-accent-soft leading-none font-semibold text-accent",
        SIZES[size],
        className,
      )}
    >
      <AvatarFace
        avatarUrl={avatarUrl}
        fallback={initialsOf(name, email)}
        size={size}
      />
    </span>
  );
}

// NOTE: fazer-ai/projects#337. The owner's badge on an agent's avatar, per size: at `xs` (20 px) it
// would be about 8 px and unreadable, so it is not drawn there. It shows the same two initials as
// the owner's own avatar, at a little over half the avatar's text size (`0.55em`, so it follows the
// density like the avatar does), which fits two capitals in the 12 px badge of `sm`.
const BADGE_SIZES: Record<AvatarSize, string | null> = {
  xs: null,
  sm: "size-3 ring-1",
  md: "size-3.5 ring-1",
  lg: "size-6 ring-2",
};

// NOTE: the initials of the name, or of the handle when there is no name.
function personInitials(name: string | null, handle: string): string {
  const source = (name ?? "").trim() || handle;
  return source
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

export interface AvatarOwner {
  name: string | null;
  handle: string;
  avatarUrl?: string | null;
}

// NOTE: a principal inside the work itself (assignees, comment authors, mention suggestions): the
// person's picture, or the initials of the name or handle on a neutral fill, or a bot glyph for an
// agent, so people and agents are told apart at a glance. An agent its owner gave a photo shows the
// photo, with the glyph while it loads or when it fails (fazer-ai/projects#208, part 2). An agent's
// avatar also carries its owner's picture (their uploaded photo first, or initials) in a round badge
// on the lower-right corner, so two people's agents are told apart too (fazer-ai/projects#337). The
// badge sits outside the circle's clip, with a ring in the surface color so it reads over any
// background. Decorative for the same reason as Avatar.
export function PersonAvatar({
  name,
  handle,
  kind,
  avatarUrl,
  owner,
  size = "sm",
  className,
}: {
  name: string | null;
  handle: string;
  kind?: "HUMAN" | "AGENT";
  avatarUrl?: string | null;
  owner?: AvatarOwner | null;
  size?: AvatarSize;
  className?: string;
}) {
  const badge = kind === "AGENT" && owner ? BADGE_SIZES[size] : null;
  return (
    <span
      aria-hidden="true"
      data-kind={kind}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full bg-bg-hover leading-none font-medium text-text-secondary",
        // NOTE: the clip keeps a picture round; an agent has none, and its badge must not be cut.
        { "overflow-hidden": kind !== "AGENT" },
        SIZES[size],
        className,
      )}
    >
      <AvatarFace
        avatarUrl={avatarUrl}
        fallback={kind === "AGENT" ? <Bot /> : personInitials(name, handle)}
        size={size}
      />
      {badge && owner && (
        <span
          data-owner-badge={owner.handle}
          className={cn(
            // NOTE: the ring is the color of the surface the avatar sits on, so the badge reads as
            // cut out of it: `bg-secondary` (panels, cards, lists) unless a surface of another color
            // sets `--avatar-ring` on itself, as a chip or a highlighted option does. Such a surface
            // is `bg-hover`, the badge's own fill, so it also sets `--avatar-badge-fill`: without it
            // an initials badge loses its disc and reads as loose letters.
            "absolute -right-1 -bottom-1 grid place-items-center overflow-hidden rounded-full bg-[color:var(--avatar-badge-fill,var(--color-bg-hover))] text-[0.55em] leading-none text-text-secondary ring-[color:var(--avatar-ring,var(--color-bg-secondary))]",
            badge,
          )}
        >
          {/* NOTE: the badge is a few pixels wide, so an uploaded photo is asked at its small size. */}
          <AvatarFace
            avatarUrl={owner.avatarUrl}
            fallback={personInitials(owner.name, owner.handle)}
            size="xs"
          />
        </span>
      )}
    </span>
  );
}
