import { describe, expect, test } from "bun:test";
import {
  extractForwardedIp,
  isPrivateAddress,
  resolveClientIp,
} from "@/api/lib/clientIp";

const requestWith = (headers: Record<string, string>) =>
  new Request("http://localhost/api/auth/google", { method: "POST", headers });

describe("isPrivateAddress", () => {
  test("recognises the addresses a local proxy connects from", () => {
    const priv = [
      "127.0.0.1",
      "10.1.2.3",
      "192.168.0.7",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
      "::1",
      "fd00::1",
      "fe80::1",
      // NOTE: Bun reports an IPv4 peer on a dual-stack socket in this form. Missing it would make
      // every containerized deployment read as a public client.
      "::ffff:127.0.0.1",
      "::ffff:172.17.0.1",
    ];
    const publicOrUnknown = [
      "203.0.113.10",
      "8.8.8.8",
      // Just outside the RFC 1918 block on either side.
      "172.15.0.1",
      "172.32.0.1",
      "2001:db8::1",
      "::ffff:203.0.113.10",
      "",
      undefined,
    ];
    for (const address of priv) {
      expect(`${address}: ${isPrivateAddress(address)}`).toBe(
        `${address}: true`,
      );
    }
    for (const address of publicOrUnknown) {
      expect(`${address}: ${isPrivateAddress(address)}`).toBe(
        `${address}: false`,
      );
    }
  });
});

describe("extractForwardedIp", () => {
  // A proxy APPENDS the peer it saw, so with one trusted hop the last entry is the only one it
  // wrote. Reading the left would let a client prepend whatever it likes and pick its own bucket.
  test("counts hops from the right, ignoring what the client prepended", () => {
    expect(
      extractForwardedIp(
        requestWith({ "x-forwarded-for": "1.2.3.4, 203.0.113.10" }),
        1,
      ),
    ).toBe("203.0.113.10");
  });

  // Cloudflare in front of the origin proxy: the last entry is Cloudflare, the client one hop in.
  test("two trusted hops read one entry further in", () => {
    expect(
      extractForwardedIp(
        requestWith({ "x-forwarded-for": "203.0.113.10, 198.51.100.1" }),
        2,
      ),
    ).toBe("203.0.113.10");
  });

  // A chain shorter than the configured hops means the config and the topology disagree. Returning
  // nothing makes the caller fall back to the peer, which over-groups; returning the leftmost entry
  // would hand a client the key instead.
  test("a chain shorter than the configured hops yields nothing", () => {
    expect(
      extractForwardedIp(requestWith({ "x-forwarded-for": "203.0.113.10" }), 2),
    ).toBeUndefined();
    expect(extractForwardedIp(requestWith({}), 1)).toBeUndefined();
  });

  // Regression: a proxy forwards headers it does not manage verbatim, so honouring one by NAME lets
  // an internet client name its own rate-limit bucket. Measured on the version that preferred
  // cf-connecting-ip: three requests rotating it produced three keys while the proxy-written
  // X-Forwarded-For entry naming the real client was ignored.
  test("headers a generic proxy would pass through untouched are ignored", () => {
    expect(
      extractForwardedIp(
        requestWith({
          "cf-connecting-ip": "10.9.9.9",
          "x-real-ip": "10.9.9.8",
          "x-forwarded-for": "203.0.113.10",
        }),
        1,
      ),
    ).toBe("203.0.113.10");
    expect(
      extractForwardedIp(
        requestWith({
          "cf-connecting-ip": "10.9.9.9",
          "x-real-ip": "10.9.9.8",
        }),
        1,
      ),
    ).toBeUndefined();
  });
});

describe("resolveClientIp", () => {
  const forwarded = { "x-forwarded-for": "203.0.113.10" };

  // The measured failure this exists for: behind a proxy every request has the SAME peer, so keying
  // on it puts the whole internet in one bucket. On the credential budget that is a site-wide login
  // outage rather than a rate limit.
  test("auto believes the headers when the request came from a private peer", () => {
    expect(
      resolveClientIp({
        request: requestWith(forwarded),
        peer: "::ffff:172.17.0.1",
        trustProxy: "auto",
        hops: 1,
      }),
    ).toBe("203.0.113.10");
  });

  // The other direction: an app reachable without a proxy must ignore the header, or a client picks
  // its own bucket (unlimited attempts) or forges someone else's (poisoning theirs).
  test("auto ignores the headers when the request came straight off the internet", () => {
    expect(
      resolveClientIp({
        request: requestWith(forwarded),
        peer: "198.51.100.7",
        trustProxy: "auto",
        hops: 1,
      }),
    ).toBe("198.51.100.7");
  });

  test("the explicit settings override the peer heuristic in both directions", () => {
    expect(
      resolveClientIp({
        request: requestWith(forwarded),
        peer: "198.51.100.7",
        trustProxy: true,
        hops: 1,
      }),
    ).toBe("203.0.113.10");
    expect(
      resolveClientIp({
        request: requestWith(forwarded),
        peer: "::ffff:172.17.0.1",
        trustProxy: false,
        hops: 1,
      }),
    ).toBe("::ffff:172.17.0.1");
  });

  // Degrading to one bucket per proxy is bad; degrading to one bucket named "unknown" for every
  // deployment at once is worse.
  test("a trusted proxy that forwards nothing falls back to the peer", () => {
    expect(
      resolveClientIp({
        request: requestWith({}),
        peer: "::ffff:172.17.0.1",
        trustProxy: "auto",
        hops: 1,
      }),
    ).toBe("::ffff:172.17.0.1");
    expect(
      resolveClientIp({
        request: requestWith({}),
        peer: undefined,
        trustProxy: "auto",
        hops: 1,
      }),
    ).toBe("unknown");
  });
});
