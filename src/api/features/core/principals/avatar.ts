import type { UserKind } from "@/../generated/prisma/client";

// NOTE: fazer-ai/projects#208. The one reading of "which image stands for this principal". Every
// select that feeds a person into a response spreads AVATAR_SELECT and every serializer calls
// avatarUrlOf, so a person's own uploaded photo (part 2) changes these two and nothing else.
// fazer-ai/projects#337: it also reads an agent's owner, whose picture the client draws in a corner
// of the agent's bot glyph (`ownerOf`); a human has none, so the join answers null.
export const AVATAR_SELECT = {
  kind: true,
  googlePictureUrl: true,
  photoId: true,
  owner: {
    select: {
      id: true,
      handle: true,
      name: true,
      kind: true,
      googlePictureUrl: true,
      photoId: true,
    },
  },
} as const;

export interface AvatarSource {
  kind: UserKind;
  googlePictureUrl: string | null;
  photoId: string | null;
}

export interface OwnerSource {
  owner:
    | (AvatarSource & { id: bigint; handle: string; name: string | null })
    | null;
}

// NOTE: part 2: an uploaded photo comes first, served by the app (`GET /api/v1/photos/:id`, the 256 px
// rendition; `?size=64` for the small one). Without one, an agent keeps the bot glyph whatever its row
// holds (it never signs in with Google, so the column is null for it anyway, and the client draws the
// glyph from `kind`), and a person falls back to the Google picture, then to initials.
export function avatarUrlOf(user: AvatarSource): string | null {
  if (user.photoId) return photoPath(user.photoId);
  if (user.kind === "AGENT") return null;
  return user.googlePictureUrl;
}

export function photoPath(photoId: string): string {
  return `/api/v1/photos/${photoId}`;
}

// NOTE: fazer-ai/projects#337. Whose agent this is, with the owner's own `avatarUrl` (an uploaded
// photo first, through `avatarUrlOf`), for every response that carries a principal; null for a
// human. Two people's agents share the bot glyph, so the owner is what tells them apart on screen.
export interface OwnerView {
  id: string;
  handle: string;
  name: string | null;
  avatarUrl: string | null;
}

export function ownerOf(user: OwnerSource): OwnerView | null {
  const { owner } = user;
  if (!owner) return null;
  return {
    id: owner.id.toString(),
    handle: owner.handle,
    name: owner.name,
    avatarUrl: avatarUrlOf(owner),
  };
}

// NOTE: fazer-ai/projects#239. A custom photo's URL measured about 1,900 characters on production,
// right under the old cap of 2,048, so the cap leaves room for Google's longer ones while still
// refusing a value no picture URL reaches.
export const PICTURE_MAX_LENGTH = 8192;

// NOTE: The hosts Google serves account pictures from. The CSP's img-src lists exactly these, and a
// claim on any other host stores null, so a stored picture is never one the browser would block
// (the claim is lh3 most of the time, but lh4 to lh6 are Google's too).
export const GOOGLE_PICTURE_ORIGINS = [3, 4, 5, 6].map(
  (n) => `https://lh${n}.googleusercontent.com`,
);

// NOTE: The `picture` of a Google account (the ID token's claim, or `userinfo`'s in the code flow), as stored. Only an https URL of a sane
// length on one of Google's picture hosts is kept: the value lands in an `<img src>` for every
// person who can see this one, and anything else (a missing claim, a non-string, `http:`, `data:`
// or another host) stores null, so the client draws initials.
export function googlePictureFromClaim(claim: unknown): string | null {
  if (typeof claim !== "string" || claim.length > PICTURE_MAX_LENGTH) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(claim);
  } catch {
    return null;
  }
  return url.protocol === "https:" &&
    GOOGLE_PICTURE_ORIGINS.includes(url.origin)
    ? url.toString()
    : null;
}
