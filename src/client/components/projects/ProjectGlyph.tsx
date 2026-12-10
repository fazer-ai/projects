import { useState } from "react";
import { withOrganizationParam } from "@/client/lib/pageOrganization";
import { cn } from "@/client/lib/utils";
import type { ProjectIcon } from "@/shared/project-icon";
import { ProjectColorDot } from "./ProjectColorDot";

// NOTE: fazer-ai/projects#441. The one glyph a project is drawn with, wherever it is named (the tree,
// the breadcrumb, the pickers, the menu, the project page): its colored circle, its emoji or its
// uploaded image. Always the same square, in steps of `--spacing`, so a title lines up whichever
// it is. An image sits on a light neutral tile with a little padding, so a dark logo with a
// transparent background reads on the dark theme and a wordmark cropped square does not touch the
// edges. Emoji are the system's own: no emoji font is shipped.
const SIZES = {
  sm: { box: "size-4", dot: "h-2.5 w-2.5", emoji: "text-sm", pad: "p-px" },
  md: { box: "size-5", dot: "h-3 w-3", emoji: "text-base", pad: "p-0.5" },
  lg: { box: "size-12", dot: "h-6 w-6", emoji: "text-4xl", pad: "p-1.5" },
} as const;

export type ProjectGlyphSize = keyof typeof SIZES;

export function ProjectGlyph({
  project,
  size = "sm",
  className,
}: {
  project: { color: string | null; icon: ProjectIcon };
  size?: ProjectGlyphSize;
  className?: string;
}) {
  const sizes = SIZES[size];
  // NOTE: a project read from somewhere that predates the field (a fixture, a payload kept from
  // before a deploy) is drawn as its circle rather than taking the sidebar down with it.
  const icon: ProjectIcon = project.icon ?? { kind: "color" };
  // NOTE: an image that does not load (replaced in another tab a moment ago) falls back to the
  // circle rather than a broken image.
  const [failed, setFailed] = useState<string | null>(null);
  const box = cn(
    "inline-flex shrink-0 items-center justify-center",
    sizes.box,
    className,
  );

  if (icon.kind === "emoji") {
    return (
      <span
        aria-hidden="true"
        data-project-glyph="emoji"
        className={cn(box, sizes.emoji, "leading-none")}
      >
        {icon.emoji}
      </span>
    );
  }
  if (icon.kind === "image" && failed !== icon.url) {
    return (
      <span
        aria-hidden="true"
        data-project-glyph="image"
        className={cn(
          box,
          sizes.pad,
          "overflow-hidden rounded-sm bg-icon-tile",
        )}
      >
        <img
          src={withOrganizationParam(
            size === "lg" ? icon.url : `${icon.url}?size=64`,
          )}
          alt=""
          draggable={false}
          onError={() => setFailed(icon.url)}
          className="h-full w-full object-contain"
        />
      </span>
    );
  }
  return (
    <span aria-hidden="true" data-project-glyph="color" className={box}>
      <ProjectColorDot color={project.color} className={sizes.dot} />
    </span>
  );
}
