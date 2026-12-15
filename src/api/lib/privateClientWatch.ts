import { isInternalAddress } from "@/api/lib/clientIp";

// NOTE: fullstack-master#802. Measured on the internal cluster on 10/12/2026: every client address the app recorded
// for a whole hour was a load balancer pod (10.42.x), because a layer in front rewrote the source and
// nothing noticed. The rate limiters then key on the node a request entered by, and any record of who
// did what holds the cluster's address instead of the person's. This watches the addresses the
// resolver hands the limiters and says so in the log when most of a window is internal.
//
// It counts requests, not distinct addresses: the failure collapses everyone into a handful of proxy
// addresses, so a distinct count would never fill. The trade-off is that an app whose users really
// are all on the private network gets this line once an hour; docs/self-hosting.md, "The client's real IP", says how to read it.

export const PRIVATE_WATCH_WINDOW = 200;
export const PRIVATE_WATCH_COOLDOWN_MS = 60 * 60 * 1000;

export type PrivateMajorityReport = {
  window: number;
  internal: number;
  examples: string[];
};

export function createPrivateClientWatch({
  warn,
  now = Date.now,
  window = PRIVATE_WATCH_WINDOW,
  cooldownMs = PRIVATE_WATCH_COOLDOWN_MS,
}: {
  warn: (report: PrivateMajorityReport) => void;
  now?: () => number;
  window?: number;
  cooldownMs?: number;
}) {
  // NOTE: A ring of the last `window` requests, so the check covers any `window` consecutive
  // requests and not only batches aligned to the process start. It keeps the internal addresses
  // themselves, so the examples in a warning come from the window that raised it.
  const ring: (string | undefined)[] = new Array(window).fill(undefined);
  let filled = 0;
  let next = 0;
  let internal = 0;
  let lastWarnedAt: number | undefined;

  const recentExamples = () => {
    const examples: string[] = [];
    for (let step = 1; step <= window && examples.length < 3; step++) {
      const address = ring[(next - step + window) % window];
      if (address !== undefined && !examples.includes(address)) {
        examples.push(address);
      }
    }
    return examples;
  };

  return {
    record(address: string) {
      const entry = isInternalAddress(address) ? address : undefined;
      if (filled === window) {
        if (ring[next] !== undefined) internal--;
      } else filled++;
      ring[next] = entry;
      next = (next + 1) % window;
      if (entry !== undefined) internal++;
      if (filled < window || internal * 2 <= window) return;
      const at = now();
      if (lastWarnedAt !== undefined && at - lastWarnedAt < cooldownMs) return;
      lastWarnedAt = at;
      warn({ window, internal, examples: recentExamples() });
    },
  };
}
