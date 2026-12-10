// NOTE: fazer-ai/projects#441 and #460. What counts as one emoji, wherever one is taken (a project's
// icon, a comment's reaction).

// NOTE: the longest RGI emoji (a family with skin tones) is 35 code units; a bound keeps the check
// cheap whatever is sent.
export const EMOJI_MAX_LENGTH = 40;

const ONE_EMOJI = /^\p{RGI_Emoji}$/v;
// NOTE: a skin tone or a hair style alone is an RGI emoji too, but only a part of one.
const COMPONENT = /^\p{Emoji_Component}$/u;

// NOTE: exactly one emoji as each OS draws it, fully qualified (`❤️`, not the bare `❤`): what the
// picker hands over. Text, two emoji or a lone skin tone are refused.
export function isOneEmoji(value: string): boolean {
  return (
    value.length <= EMOJI_MAX_LENGTH &&
    ONE_EMOJI.test(value) &&
    !COMPONENT.test(value)
  );
}
