// NOTE: fazer-ai/projects#294, Codex r2 on #299. The viewer's audio and video as one small state machine,
// so a dead link, a link the server could not renew for now and a file this browser cannot play are
// three different things:
//   loading         the first signed link is on its way;
//   playing         the player has a link (paused or playing);
//   renewing        a fresh link is on its way: before the old one expires, or after the player failed;
//   renewal-failed  the link request itself failed (network, 503, 429): retryable, with Retry;
//   cannot-play     terminal: a decode error, or a second failure with no playback in between.
// Every link that arrives is a new `generation`, which the player is keyed by, so even a renewed URL
// equal to the dead one (two signatures in the same second) reloads it.
//
// What carries over to the new player (position, playing, mute, volume, speed) is read from the live
// element at swap time, when the new link arrives (or the request fails and the player leaves the
// screen), never when the renewal starts, so what the person did meanwhile survives; it is tagged with
// the generation it is for and spent only by that generation's `loadedmetadata`. While renewing after
// a failure (Retry) no player is on screen: the dead URL is never mounted again (Codex r4 on #299).

export interface MediaLink {
  url: string;
  expiresAt: string;
}

// NOTE: where to pick up once the next link has loaded, and how: the new element starts from the
// browser's defaults, so mute, volume and speed come along with the position (Codex r3 on #299).
export interface MediaResume {
  time: number;
  playing: boolean;
  muted?: boolean;
  volume?: number;
  playbackRate?: number;
}

export type MediaPhase =
  | "loading"
  | "playing"
  | "renewing"
  | "renewal-failed"
  | "cannot-play";

export interface MediaState {
  phase: MediaPhase;
  link: MediaLink | null;
  generation: number;
  // NOTE: bumped for every link request, so the effect that sends it runs once per request.
  request: number;
  // NOTE: renewals the player's errors asked for since playback last ran; a failure past one is terminal.
  strikes: number;
  // NOTE: whether the current player stays on screen while renewing: yes when the renewal started
  // from it (before expiry, or after its error), no after a failed request (Retry).
  holdsPlayer: boolean;
  // NOTE: the state to carry over, and the generation it is for (null until a link is chosen).
  resume: MediaResume | null;
  resumeFor: number | null;
  error: unknown;
}

export type MediaEvent =
  // NOTE: `snapshot` is the live player's state when the link arrived, null with no player on screen.
  | { type: "linked"; link: MediaLink; snapshot: MediaResume | null }
  | { type: "link-failed"; error: unknown; snapshot: MediaResume | null }
  | { type: "retry" }
  | { type: "expiring" }
  | { type: "media-error"; code: number | null; snapshot: MediaResume | null }
  | { type: "played" }
  | { type: "resumed"; generation: number };

// NOTE: HTMLMediaElement's MediaError codes.
export const MEDIA_ERR_DECODE = 3;

export const initialMediaState: MediaState = {
  phase: "loading",
  link: null,
  generation: 0,
  request: 0,
  strikes: 0,
  holdsPlayer: false,
  resume: null,
  resumeFor: null,
  error: null,
};

// NOTE: what the player of `generation` should restore, if anything: only the one it was saved for.
export function resumeOf(
  state: MediaState,
  generation: number,
): MediaResume | null {
  return state.resumeFor === generation ? state.resume : null;
}

export function mediaReducer(state: MediaState, event: MediaEvent): MediaState {
  switch (event.type) {
    case "linked": {
      if (state.phase !== "loading" && state.phase !== "renewing") return state;
      const generation = state.generation + 1;
      const resume = event.snapshot ?? state.resume;
      return {
        ...state,
        phase: "playing",
        link: event.link,
        generation,
        holdsPlayer: false,
        resume,
        resumeFor: resume ? generation : null,
        error: null,
      };
    }
    case "link-failed":
      if (state.phase !== "loading" && state.phase !== "renewing") return state;
      return {
        ...state,
        phase: "renewal-failed",
        holdsPlayer: false,
        resume: event.snapshot ?? state.resume,
        resumeFor: null,
        error: event.error,
      };
    case "retry":
      if (state.phase !== "renewal-failed") return state;
      return {
        ...state,
        phase: state.link ? "renewing" : "loading",
        request: state.request + 1,
        holdsPlayer: false,
        error: null,
      };
    case "expiring":
      if (state.phase !== "playing") return state;
      return {
        ...state,
        phase: "renewing",
        request: state.request + 1,
        holdsPlayer: true,
      };
    case "media-error":
      if (state.phase !== "playing") return state;
      if (event.code === MEDIA_ERR_DECODE || state.strikes >= 1) {
        return { ...state, phase: "cannot-play" };
      }
      return {
        ...state,
        phase: "renewing",
        request: state.request + 1,
        strikes: state.strikes + 1,
        holdsPlayer: true,
        resume: event.snapshot ?? state.resume,
        resumeFor: null,
      };
    case "played":
      return state.strikes === 0 ? state : { ...state, strikes: 0 };
    case "resumed":
      return state.resumeFor !== event.generation
        ? state
        : { ...state, resume: null, resumeFor: null };
  }
}
