import { EMOJI_MAX_LENGTH, isOneEmoji } from "@/shared/emoji";

// NOTE: fazer-ai/projects#441. What a project is drawn as: its colored circle (the default), an emoji
// or an uploaded image. The color stays in every case; the icon replaces only the glyph.

export type ProjectIcon =
  | { kind: "color" }
  | { kind: "emoji"; emoji: string }
  | { kind: "image"; url: string };

// NOTE: what a write sends; an image is uploaded on its own route (`PUT /projects/:id/icon`).
export type ProjectIconInput =
  | { kind: "color" }
  | { kind: "emoji"; emoji: string };

export const PROJECT_ICON_KINDS = ["color", "emoji", "image"] as const;

// NOTE: the same bound and the same rule as a reaction (`src/shared/emoji.ts`).
export const PROJECT_EMOJI_MAX_LENGTH = EMOJI_MAX_LENGTH;

export function isProjectEmoji(value: string): boolean {
  return isOneEmoji(value);
}

export function projectIconUrl(projectId: string, iconId: string): string {
  return `/api/v1/projects/${projectId}/icon/${iconId}`;
}

// NOTE: the URL names the project by its number in the organization, its id on the wire.
export function projectIconOf(row: {
  number: { toString(): string };
  iconEmoji: string | null;
  iconId: string | null;
}): ProjectIcon {
  if (row.iconId !== null) {
    return {
      kind: "image",
      url: projectIconUrl(row.number.toString(), row.iconId),
    };
  }
  if (row.iconEmoji !== null) return { kind: "emoji", emoji: row.iconEmoji };
  return { kind: "color" };
}
