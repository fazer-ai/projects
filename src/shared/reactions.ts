import { EMOJI_MAX_LENGTH, isOneEmoji } from "@/shared/emoji";

// NOTE: fazer-ai/projects#407 and #460. A reaction is any one emoji; these six (GitHub's set) are the
// quick ones every screen offers first, in this order.
export const QUICK_REACTIONS = ["👍", "❤️", "😄", "🎉", "👀", "✅"] as const;

export const REACTION_EMOJI_MAX_LENGTH = EMOJI_MAX_LENGTH;

export function isReactionEmoji(value: string): boolean {
  return isOneEmoji(value);
}
