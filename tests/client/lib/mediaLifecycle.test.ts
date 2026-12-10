import { describe, expect, test } from "bun:test";
import {
  initialMediaState,
  MEDIA_ERR_DECODE,
  type MediaEvent,
  type MediaResume,
  type MediaState,
  mediaReducer,
  resumeOf,
} from "@/client/lib/mediaLifecycle";

// NOTE: Codex r2, r4 on #299: the viewer's media lifecycle, transition by transition.

const LINK = {
  url: "https://bucket.example/a?s=1",
  expiresAt: "2099-01-01T00:00:00.000Z",
};
const AT = {
  time: 12,
  playing: true,
  muted: true,
  volume: 0.4,
  playbackRate: 1.5,
};
const LATER = {
  time: 20,
  playing: true,
  muted: false,
  volume: 1,
  playbackRate: 1,
};
const linked = (snapshot: MediaResume | null = null): MediaEvent => ({
  type: "linked",
  link: LINK,
  snapshot,
});
const run = (events: MediaEvent[], from: MediaState = initialMediaState) =>
  events.reduce(mediaReducer, from);
const playing = run([linked()]);

describe("mediaReducer", () => {
  test("a link arrives: playing, in a new generation each time, even for the same URL", () => {
    expect(playing.phase).toBe("playing");
    expect(resumeOf(playing, playing.generation)).toBeNull();
    const two = run(
      [{ type: "media-error", code: 2, snapshot: AT }, linked(AT)],
      playing,
    );
    expect(two.phase).toBe("playing");
    expect(two.generation).toBe(playing.generation + 1);
  });

  test("a decode error is terminal at once; any other error renews once, and again only after playback ran", () => {
    expect(
      run(
        [{ type: "media-error", code: MEDIA_ERR_DECODE, snapshot: AT }],
        playing,
      ).phase,
    ).toBe("cannot-play");
    const renewed = run(
      [{ type: "media-error", code: 4, snapshot: AT }, linked(AT)],
      playing,
    );
    expect(renewed.strikes).toBe(1);
    expect(
      run([{ type: "media-error", code: 4, snapshot: AT }], renewed).phase,
    ).toBe("cannot-play");
    expect(
      run(
        [{ type: "played" }, { type: "media-error", code: 2, snapshot: AT }],
        renewed,
      ).phase,
    ).toBe("renewing");
  });

  test("a renewal before expiry costs no strike and keeps the player on screen; a failed request is retryable, with no player until the new link", () => {
    const due = run([{ type: "expiring" }], playing);
    expect(due.phase).toBe("renewing");
    expect(due.strikes).toBe(0);
    expect(due.holdsPlayer).toBe(true);
    const failed = run(
      [{ type: "link-failed", error: new Error("503"), snapshot: AT }],
      due,
    );
    expect(failed.phase).toBe("renewal-failed");
    const retried = run([{ type: "retry" }], failed);
    expect(retried.phase).toBe("renewing");
    expect(retried.holdsPlayer).toBe(false);
    expect(retried.request).toBe(failed.request + 1);
    expect(
      run([
        { type: "link-failed", error: null, snapshot: null },
        { type: "retry" },
      ]).phase,
    ).toBe("loading");
  });

  test("the state carried over is the one at swap time, not the one when the renewal started (Codex r4 repro 2)", () => {
    const swapped = run([{ type: "expiring" }, linked(LATER)], playing);
    expect(resumeOf(swapped, swapped.generation)).toEqual(LATER);
  });

  test("after a failed renewal, the snapshot taken when the player left the screen reaches the new player, and only it (Codex r4 repro 1)", () => {
    const failed = run(
      [
        { type: "media-error", code: 2, snapshot: AT },
        { type: "link-failed", error: null, snapshot: AT },
        { type: "retry" },
      ],
      playing,
    );
    // NOTE: with no player on screen, the new link brings no snapshot of its own.
    const renewed = run([linked(null)], failed);
    expect(resumeOf(renewed, renewed.generation)).toEqual(AT);
    // NOTE: another generation's metadata spends nothing.
    const stray = run(
      [{ type: "resumed", generation: renewed.generation - 1 }],
      renewed,
    );
    expect(resumeOf(stray, renewed.generation)).toEqual(AT);
    const spent = run(
      [{ type: "resumed", generation: renewed.generation }],
      renewed,
    );
    expect(resumeOf(spent, renewed.generation)).toBeNull();
  });

  test("events out of their phase change nothing", () => {
    const terminal = run(
      [{ type: "media-error", code: MEDIA_ERR_DECODE, snapshot: AT }],
      playing,
    );
    for (const event of [
      linked(AT),
      { type: "retry" },
      { type: "expiring" },
      { type: "media-error", code: 2, snapshot: AT },
    ] as MediaEvent[]) {
      expect(mediaReducer(terminal, event)).toBe(terminal);
    }
  });

  // NOTE: mutation round on c3af5dd7: the snapshot rules, one by one.
  test("the latest snapshot wins: a player's state when the link arrives beats the one saved at its error", () => {
    const renewed = run(
      [{ type: "media-error", code: 2, snapshot: AT }, linked(LATER)],
      playing,
    );
    expect(resumeOf(renewed, renewed.generation)).toEqual(LATER);
  });

  test("a failed request keeps the snapshot taken as the player leaves the screen, and the next link carries it", () => {
    const renewed = run(
      [
        { type: "expiring" },
        { type: "link-failed", error: null, snapshot: LATER },
        { type: "retry" },
        linked(null),
      ],
      playing,
    );
    expect(resumeOf(renewed, renewed.generation)).toEqual(LATER);
    const afterError = run(
      [
        { type: "media-error", code: 2, snapshot: AT },
        { type: "link-failed", error: null, snapshot: LATER },
        { type: "retry" },
        linked(null),
      ],
      playing,
    );
    expect(resumeOf(afterError, afterError.generation)).toEqual(LATER);
  });

  test("a snapshot taken at an error is kept for the link that follows", () => {
    const renewed = run(
      [{ type: "media-error", code: 2, snapshot: AT }, linked(null)],
      playing,
    );
    expect(resumeOf(renewed, renewed.generation)).toEqual(AT);
  });

  test("resumeOf answers only for the generation the state was saved for", () => {
    const pending = run(
      [{ type: "media-error", code: 2, snapshot: AT }],
      playing,
    );
    expect(resumeOf(pending, pending.generation)).toBeNull();
    const renewed = run([linked(AT)], pending);
    expect(resumeOf(renewed, renewed.generation - 1)).toBeNull();
    expect(resumeOf(renewed, renewed.generation + 1)).toBeNull();
  });
});
