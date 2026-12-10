import { parseOriginList } from "@/api/lib/origins";

// NOTE: FRAME_ANCESTORS, the origins allowed to show the app inside an iframe (the collab, at
// https://collab.fazer.ai). Each entry must be a bare origin, exactly what `new URL(x).origin` gives
// back: a scheme, a host and an optional port, with no path, no wildcard and no CSP keyword. The
// value goes straight into the `frame-ancestors` directive, so anything looser is refused at boot
// instead of widening who can frame the app (a `*`, a `https:`) or breaking the header (a `;`).
// Empty or unset keeps the app framable by its own origin only.
export function parseFrameAncestors(raw: string | undefined): string[] {
  return parseOriginList(raw, "FRAME_ANCESTORS", "https://collab.fazer.ai");
}
