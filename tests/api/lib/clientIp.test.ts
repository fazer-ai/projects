import { describe, expect, test } from "bun:test";
import {
  canonicalAddress,
  clientNetwork,
  countForwardedHops,
  isInternalAddress,
  isPrivateAddress,
  parseTrustedProxies,
  resolveClientIp,
  walkForwardedFor,
} from "@/api/lib/clientIp";

const requestWith = (headers: Record<string, string>) =>
  new Request("http://localhost/api/auth/login", { method: "POST", headers });

const forwardedFor = (value: string) =>
  requestWith({ "x-forwarded-for": value });

const defaults = parseTrustedProxies(undefined);
// NOTE: The topology of fullstack-master#802: a k3s pod network in front of the app, Cloudflare in front of that.
const withCloudflare = parseTrustedProxies(
  "10.42.0.0/16, 173.245.48.0/20, 2400:cb00::/32",
);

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
      // NOTE: carrier-grade NAT is internal, but no proxy of ours connects from it, so it is not
      // trusted by default. The private-majority warning counts it (isInternalAddress).
      "100.64.0.1",
      "not an address",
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

  test("the internal set adds carrier-grade NAT and nothing public", () => {
    for (const address of ["100.64.0.1", "100.127.255.254", "10.42.1.7"]) {
      expect(`${address}: ${isInternalAddress(address)}`).toBe(
        `${address}: true`,
      );
    }
    for (const address of ["100.63.255.255", "100.128.0.1", "172.32.0.1"]) {
      expect(`${address}: ${isInternalAddress(address)}`).toBe(
        `${address}: false`,
      );
    }
  });
});

describe("canonicalAddress", () => {
  // fazer-ai-hub#632: the peer arrives as ::ffff:a.b.c.d and the forwarded entry as a.b.c.d, so
  // without one spelling the same client had two rate-limit buckets.
  test("every spelling of one address is one key", () => {
    const cases: [string, string][] = [
      ["::ffff:198.51.100.17", "198.51.100.17"],
      ["::FFFF:198.51.100.17", "198.51.100.17"],
      ["::ffff:c633:6411", "198.51.100.17"],
      ["198.51.100.17:4431", "198.51.100.17"],
      [" 198.51.100.17 ", "198.51.100.17"],
      ["2001:DB8:0:0::1", "2001:db8::1"],
      ["[2001:db8::1]:443", "2001:db8::1"],
      ["[::ffff:10.42.1.7]", "10.42.1.7"],
      // NOTE: a link-local peer can carry its interface; the URL parser refuses the zone.
      ["fe80::12%eth0", "fe80::12"],
      ["FE80::0:12%en0", "fe80::12"],
    ];
    for (const [raw, expected] of cases) {
      expect(`${raw} -> ${canonicalAddress(raw)}`).toBe(
        `${raw} -> ${expected}`,
      );
    }
  });

  // fazer-ai-hub#630: a value that is not an address used to become the limiter key as it came.
  test("a value that is not an address has no key", () => {
    for (const raw of [
      "192.0.2.101 a1",
      "unknown",
      "999.1.1.1",
      "1.2.3",
      "",
      "[nope]",
    ]) {
      expect(`${raw}: ${canonicalAddress(raw)}`).toBe(`${raw}: undefined`);
    }
  });

  // NOTE: #1196 (fullstack-master#916). The zone is taken off only once the whole value reads as an IPv6 with an interface
  // name: an empty zone, or text after the name, used to leave a valid key behind.
  test("an IPv6 zone that is empty or carries more than a name makes no key", () => {
    for (const raw of [
      "fe80::12%",
      "fe80::12%eth0 a1",
      "fe80::12%eth0/64",
      "%eth0",
      "10.0.0.8%eth0",
    ]) {
      expect(`${raw}: ${canonicalAddress(raw)}`).toBe(`${raw}: undefined`);
    }
    expect(
      resolveClientIp({
        request: forwardedFor("fe80::12%"),
        peer: "10.0.0.8",
        trustProxy: "auto",
        trusted: defaults,
      }),
    ).toBe("10.0.0.8");
  });
});

describe("parseTrustedProxies", () => {
  test("unset means the private ranges, the trust the template always had", () => {
    expect(defaults.entries).toEqual(["private"]);
    expect(defaults.has("10.42.1.7")).toBe(true);
    expect(defaults.has("::ffff:172.17.0.1")).toBe(true);
    expect(defaults.has("203.0.113.10")).toBe(false);
  });

  test("a list replaces the default, and `private` brings it back", () => {
    expect(withCloudflare.has("192.168.0.7")).toBe(false);
    expect(withCloudflare.has("173.245.63.254")).toBe(true);
    expect(withCloudflare.has("173.245.64.1")).toBe(false);
    expect(withCloudflare.has("2400:cb00::7")).toBe(true);
    const both = parseTrustedProxies("private 173.245.48.0/20");
    expect(both.has("192.168.0.7")).toBe(true);
    expect(both.has("173.245.50.9")).toBe(true);
    expect(parseTrustedProxies("203.0.113.5").has("203.0.113.5")).toBe(true);
    expect(parseTrustedProxies("203.0.113.5").has("203.0.113.6")).toBe(false);
    // A dual-stack spelling of a range covers the same IPv4 addresses.
    const mapped = parseTrustedProxies("::ffff:10.42.0.0/112");
    expect(mapped.has("10.42.9.9")).toBe(true);
    expect(mapped.has("::ffff:10.42.9.9")).toBe(true);
    expect(mapped.has("10.43.0.1")).toBe(false);
    expect(parseTrustedProxies("::ffff:10.42.1.7").has("10.42.1.7")).toBe(true);
    const zoned = parseTrustedProxies("fe80::12%eth0");
    expect(zoned.has("fe80::12")).toBe(true);
    expect(zoned.has("fe80::13")).toBe(false);
  });

  // NOTE: all separators was meant to be a list; reading it as the default would also switch off
  // the boot check of the retired TRUSTED_PROXY_HOPS.
  test("a value with separators and no entries refuses to boot", () => {
    for (const raw of [",", " , ", ",,"]) {
      expect(() => parseTrustedProxies(raw)).toThrow(
        "TRUSTED_PROXIES has no entries",
      );
    }
    expect(parseTrustedProxies("  ").entries).toEqual(["private"]);
  });

  test("an entry that cannot be read refuses to boot", () => {
    for (const raw of [
      "10.42.0.0/33",
      "10.42.0.0/",
      "10.42.0.0/16/2",
      "10.42.0.0/x",
      "proxy.internal",
      "2400:cb00::/129",
      "::ffff:10.42.0.0/95",
      "fe80::12%",
      "fe80::12%/64",
      "fe80::12%eth0:1",
    ]) {
      expect(() => parseTrustedProxies(raw)).toThrow(
        "TRUSTED_PROXIES must list addresses or CIDR ranges",
      );
    }
  });
});

describe("walkForwardedFor", () => {
  // A proxy APPENDS the peer it saw, so the first entry from the right that no trusted proxy wrote
  // is the client. Whatever the client prepended sits to its left and is never reached.
  test("the first untrusted entry from the right is the client", () => {
    expect(
      walkForwardedFor(forwardedFor("1.2.3.4, 203.0.113.10"), defaults),
    ).toBe("203.0.113.10");
    expect(
      walkForwardedFor(
        forwardedFor("203.0.113.77, 173.245.64.1, 173.245.63.254"),
        withCloudflare,
      ),
    ).toBe("173.245.64.1");
  });

  // fullstack-master#802: the same configuration resolves the client with Cloudflare in front, without it, and
  // with an extra internal hop, so DNS can enter and leave the proxy without touching the app.
  test("the answer does not depend on how many proxies are in front", () => {
    for (const chain of [
      "198.51.100.17, 173.245.50.9",
      "198.51.100.17",
      "198.51.100.17, 10.42.2.8, 173.245.51.4",
      "203.0.113.1, 198.51.100.17, 2400:cb00::9",
    ]) {
      expect(
        `${chain} -> ${walkForwardedFor(forwardedFor(chain), withCloudflare)}`,
      ).toBe(`${chain} -> 198.51.100.17`);
    }
  });

  // fazer-ai-hub#630. Nothing past a value that is not an address can be attributed to a trusted
  // proxy, so the walk gives up and the caller keys on the peer.
  test("an entry that is not an address breaks the chain", () => {
    for (const chain of [
      "192.0.2.101 a1",
      "203.0.113.77, 192.0.2.101 a1, 173.245.50.9",
      "203.0.113.77, unknown",
      // A missing hop is a broken chain too, not two adjacent entries.
      "203.0.113.77, , 173.245.50.9",
      "203.0.113.77, 173.245.50.9,",
    ]) {
      expect(walkForwardedFor(forwardedFor(chain), withCloudflare)).toBe(
        undefined,
      );
    }
  });

  test("a chain of trusted entries yields the leftmost, the client on the private network", () => {
    expect(
      walkForwardedFor(forwardedFor("192.168.1.10, 10.42.2.8"), defaults),
    ).toBe("192.168.1.10");
  });

  test("a link-local hop with its interface is a trusted hop, not a broken chain", () => {
    expect(
      walkForwardedFor(forwardedFor("203.0.113.7, fe80::12%eth0"), defaults),
    ).toBe("203.0.113.7");
  });

  test("the forwarded entry comes out in the one spelling", () => {
    expect(
      walkForwardedFor(
        forwardedFor("203.0.113.2, ::ffff:198.51.100.17, 173.245.50.9"),
        withCloudflare,
      ),
    ).toBe("198.51.100.17");
  });

  // Regression: a proxy forwards headers it does not manage verbatim, so honouring one by NAME lets
  // an internet client name its own rate-limit bucket. Measured on the version that preferred
  // cf-connecting-ip: three requests rotating it produced three keys while the proxy-written
  // X-Forwarded-For entry naming the real client was ignored.
  test("headers a generic proxy would pass through untouched are ignored", () => {
    expect(
      walkForwardedFor(
        requestWith({
          "cf-connecting-ip": "10.9.9.9",
          "x-real-ip": "10.9.9.8",
          "x-forwarded-for": "203.0.113.10",
        }),
        defaults,
      ),
    ).toBe("203.0.113.10");
    expect(
      walkForwardedFor(
        requestWith({
          "cf-connecting-ip": "10.9.9.9",
          "x-real-ip": "10.9.9.8",
        }),
        defaults,
      ),
    ).toBeUndefined();
    expect(walkForwardedFor(requestWith({}), defaults)).toBeUndefined();
  });
});

describe("resolveClientIp", () => {
  const forwarded = forwardedFor("203.0.113.10");

  // The measured failure this exists for: behind a proxy every request has the SAME peer, so keying
  // on it puts the whole internet in one bucket. On the credential budget that is a site-wide login
  // outage rather than a rate limit.
  test("auto believes the header when the peer is a trusted proxy", () => {
    expect(
      resolveClientIp({
        request: forwarded,
        peer: "::ffff:172.17.0.1",
        trustProxy: "auto",
        trusted: defaults,
      }),
    ).toBe("203.0.113.10");
  });

  // The other direction: an app reachable without a proxy must ignore the header, or a client picks
  // its own bucket (unlimited attempts) or forges someone else's (poisoning theirs). That holds even
  // when the header ends in an address of the trusted list.
  test("auto ignores the header when the request came straight off the internet", () => {
    expect(
      resolveClientIp({
        request: forwarded,
        peer: "198.51.100.7",
        trustProxy: "auto",
        trusted: defaults,
      }),
    ).toBe("198.51.100.7");
    expect(
      resolveClientIp({
        request: forwardedFor("203.0.113.77, 173.245.50.9"),
        peer: "198.51.100.17",
        trustProxy: "auto",
        trusted: withCloudflare,
      }),
    ).toBe("198.51.100.17");
  });

  test("true believes any peer, false none", () => {
    expect(
      resolveClientIp({
        request: forwardedFor("198.51.100.17"),
        peer: "203.0.113.12",
        trustProxy: true,
        trusted: defaults,
      }),
    ).toBe("198.51.100.17");
    expect(
      resolveClientIp({
        request: forwardedFor("198.51.100.17"),
        peer: "10.42.1.7",
        trustProxy: false,
        trusted: defaults,
      }),
    ).toBe("10.42.1.7");
  });

  test("the peer is the key when the chain is missing or broken", () => {
    expect(
      resolveClientIp({
        request: requestWith({}),
        peer: "10.42.1.7",
        trustProxy: "auto",
        trusted: withCloudflare,
      }),
    ).toBe("10.42.1.7");
    expect(
      resolveClientIp({
        request: forwardedFor("203.0.113.77, 192.0.2.101 a1, 173.245.50.9"),
        peer: "10.42.1.7",
        trustProxy: "auto",
        trusted: withCloudflare,
      }),
    ).toBe("10.42.1.7");
  });

  // fazer-ai-hub#632: one client, one key, whichever path named it.
  test("the key never carries the mapped prefix", () => {
    const peerOnly = (trustProxy: boolean | "auto") =>
      resolveClientIp({
        request: requestWith({}),
        peer: "::ffff:198.51.100.17",
        trustProxy,
        trusted: withCloudflare,
      });
    expect(peerOnly(false)).toBe("198.51.100.17");
    expect(peerOnly("auto")).toBe("198.51.100.17");
    expect(peerOnly(true)).toBe("198.51.100.17");
    for (const header of ["198.51.100.17", "::ffff:198.51.100.17"]) {
      expect(
        resolveClientIp({
          request: forwardedFor(header),
          peer: "::ffff:10.42.1.7",
          trustProxy: "auto",
          trusted: withCloudflare,
        }),
      ).toBe("198.51.100.17");
    }
    expect(
      resolveClientIp({
        request: requestWith({}),
        peer: "::ffff:10.42.1.7",
        trustProxy: "auto",
        trusted: withCloudflare,
      }),
    ).toBe("10.42.1.7");
  });

  // In app.handle() there is no socket and so no peer: one shared, named bucket.
  test("no peer and nothing believed is the unknown bucket", () => {
    expect(
      resolveClientIp({
        request: requestWith({}),
        peer: undefined,
        trustProxy: "auto",
        trusted: defaults,
      }),
    ).toBe("unknown");
  });
});

// fullstack-master#802. The resolver of an installation that only sets TRUSTED_PROXY_HOPS: as before, with the key
// in one spelling and a value that is not an address falling back to the peer.
describe("countForwardedHops", () => {
  test("the client is the entry that many from the right", () => {
    const chain = forwardedFor("203.0.113.77, 198.51.100.17, 192.0.2.12");
    expect(countForwardedHops(chain, 1)).toBe("192.0.2.12");
    expect(countForwardedHops(chain, 2)).toBe("198.51.100.17");
    expect(countForwardedHops(forwardedFor("192.0.2.12"), 2)).toBeUndefined();
    expect(
      countForwardedHops(forwardedFor("::ffff:198.51.100.17, 192.0.2.12"), 2),
    ).toBe("198.51.100.17");
    expect(
      countForwardedHops(forwardedFor("192.0.2.101 a1, 192.0.2.12"), 2),
    ).toBeUndefined();
  });

  test("the resolver uses it in place of the walk and falls back to the peer", () => {
    const resolve = (header: string) =>
      resolveClientIp({
        request: forwardedFor(header),
        peer: "::ffff:10.42.1.7",
        trustProxy: "auto",
        trusted: defaults,
        legacyHops: 2,
      });
    expect(resolve("203.0.113.77, 198.51.100.17, 192.0.2.12")).toBe(
      "198.51.100.17",
    );
    expect(resolve("192.0.2.12")).toBe("10.42.1.7");
    expect(
      resolveClientIp({
        request: forwardedFor("203.0.113.77, 198.51.100.17, 192.0.2.12"),
        peer: "198.51.100.99",
        trustProxy: "auto",
        trusted: defaults,
        legacyHops: 2,
      }),
    ).toBe("198.51.100.99");
  });
});

// NOTE: fazer-ai/projects#1671.
describe("clientNetwork", () => {
  test.each([
    ["203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001::3:4:5:6:7:8", "2001:0:3:4::/64"],
    ["::1", "::1"],
    ["64:ff9b::cb00:7107", "64:ff9b::cb00:7107"],
  ])("%s counts as %s", (address, network) => {
    expect(clientNetwork(address)).toBe(network);
  });
});
