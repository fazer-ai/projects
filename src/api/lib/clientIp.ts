import { BlockList, isIP } from "node:net";

// Resolving the address a request "came from" is a trust decision, not a lookup: every candidate
// header is attacker-controlled unless a proxy we trust overwrote it. Getting it wrong in either
// direction breaks the rate limiters that key on the result: trust a header nobody sanitizes and a
// client picks its own bucket (unlimited attempts, or poisoning someone else's); ignore one that a
// real proxy set and EVERY client collapses into a single bucket, which for the credential budget is
// a site-wide login outage rather than a limit. docs/rate-limiting.md, "Which address is the client".

type Range = readonly [address: string, prefix: number];

// NOTE: The ranges a local reverse proxy actually connects from: loopback, the three RFC 1918
// blocks, link-local (RFC 3927), plus the IPv6 equivalents. A Docker bridge is 172.17-ish and a k3s
// pod 10.42-ish, so both fall in RFC 1918. This is what `private` means in TRUSTED_PROXIES and what
// the list holds when the variable is unset.
const PRIVATE_RANGES: readonly Range[] = [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
  ["::1", 128],
  ["::", 128],
  ["fc00::", 7],
  ["fe80::", 10],
];

// NOTE: Carrier-grade NAT (RFC 6598). Not trusted by default, since nothing in the app's own
// deployments connects from it, but a client address in it is as internal as RFC 1918: a request off
// the public internet never carries one. Only the private-majority warning counts it.
const SHARED_RANGES: readonly Range[] = [["100.64.0.0", 10]];

const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

// The one spelling of an address, or undefined when the value is not an IP. Every key the limiters
// see goes through here, so the same client is the same bucket whichever path named it: Bun reports
// an IPv4 peer on a dual-stack socket as `::ffff:a.b.c.d` while a proxy writes `a.b.c.d` in
// X-Forwarded-For, and before this the two landed in different buckets (fazer-ai-hub#632).
export function canonicalAddress(
  raw: string | undefined | null,
): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim().toLowerCase();
  // NOTE: A proxy may write the port next to the address: `[2001:db8::1]:443` or `192.0.2.1:443`.
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed?.[1]) value = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(value))
    value = value.slice(0, value.indexOf(":"));
  // NOTE: A link-local IPv6 can carry its interface (`fe80::12%eth0`), which isIP accepts and the
  // URL parser below refuses. The zone names a local interface, not a different host, so it goes,
  // but only once the whole value has been read as an IPv6 with an interface name (#1196, from
  // fullstack-master#916): an empty zone (`fe80::12%`) or one with anything after the name
  // (`fe80::12%eth0 a1`) is not an address.
  const zone = value.indexOf("%");
  if (zone >= 0) {
    if (
      isIP(value.slice(0, zone)) !== 6 ||
      !/^[0-9a-z._-]+$/.test(value.slice(zone + 1))
    ) {
      return undefined;
    }
    value = value.slice(0, zone);
  }
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;
  // NOTE: The URL parser serializes IPv6 in its canonical compressed form, so `2001:DB8:0::1` and
  // `2001:db8::1` are one key. It writes a mapped IPv4 in hex, which is unwrapped below.
  let canonical: string;
  try {
    canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = MAPPED_HEX.exec(canonical);
  if (mapped?.[1] && mapped[2]) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return canonical;
}

// NOTE: The NAT64 prefix (RFC 6052): a translator writes each IPv4 client as `64:ff9b::a.b.c.d`.
const NAT64 = /^64:ff9b::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?)?$/;

// NOTE: fazer-ai/projects#1671. Who a client is when its attempts are counted, from its canonical address:
// an IPv4 address whole, an IPv6 one by its /64, since a single IPv6 connection is handed a whole /64 at
// least. Loopback and an IPv4 client behind NAT64 stay whole. The rate limiters still count each address.
export function clientNetwork(address: string): string {
  if (isIP(address) !== 6 || address === "::1" || NAT64.test(address)) {
    return address;
  }
  const [head = "", tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":").length : 0;
    while (groups.length + after < 8) groups.push("0");
    if (after) groups.push(...tail.split(":"));
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

function blockListOf(ranges: readonly Range[]): BlockList {
  const list = new BlockList();
  for (const [address, prefix] of ranges) {
    list.addSubnet(address, prefix, isIP(address) === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

function contains(list: BlockList, address: string): boolean {
  return list.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

const privateList = blockListOf(PRIVATE_RANGES);
const internalList = blockListOf([...PRIVATE_RANGES, ...SHARED_RANGES]);

export function isPrivateAddress(address: string | undefined | null): boolean {
  const canonical = canonicalAddress(address);
  return canonical !== undefined && contains(privateList, canonical);
}

// A client address no request off the public internet can carry: the private ranges plus the
// carrier-grade NAT block. When most recent clients look like this, the proxy chain is hiding them.
export function isInternalAddress(address: string | undefined | null): boolean {
  const canonical = canonicalAddress(address);
  return canonical !== undefined && contains(internalList, canonical);
}

// The proxies whose X-Forwarded-For entries are believed: the peer when TRUST_PROXY is auto, and
// every hop the walk skips. Built once at boot from TRUSTED_PROXIES.
export class TrustedProxies {
  readonly #list: BlockList;
  readonly entries: readonly string[];

  constructor(ranges: readonly Range[], entries: readonly string[]) {
    this.#list = blockListOf(ranges);
    this.entries = entries;
  }

  has(address: string | undefined): boolean {
    const canonical = canonicalAddress(address);
    return canonical !== undefined && contains(this.#list, canonical);
  }
}

// TRUSTED_PROXIES: addresses and CIDRs separated by commas or spaces, plus the word `private` for
// PRIVATE_RANGES. Empty means `private`, which is the trust the app always had. Anything else
// refuses to boot: a typo here silently changes who shares a rate-limit bucket.
export function parseTrustedProxies(raw: string | undefined): TrustedProxies {
  const tokens = (raw ?? "")
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  // NOTE: Only an unset or blank value means the default. A value that is all separators was
  // meant to be a list, and reading it as `private` would also let it switch off the check of
  // the retired TRUSTED_PROXY_HOPS in src/config.ts.
  if (!tokens.length && (raw ?? "").trim() !== "") {
    throw new Error(
      `TRUSTED_PROXIES has no entries, got "${raw}". Leave it empty for the private ranges, or list addresses or CIDR ranges.`,
    );
  }
  const entries = tokens.length ? tokens : ["private"];
  const ranges: Range[] = [];
  for (const entry of entries) {
    if (entry.toLowerCase() === "private") {
      ranges.push(...PRIVATE_RANGES);
      continue;
    }
    const [addressPart, prefixPart, extra] = entry.split("/");
    const address = canonicalAddress(addressPart);
    const family = address ? isIP(address) : 0;
    // NOTE: A mapped range like `::ffff:10.42.0.0/112` is read in its own family and lands on the
    // IPv4 range it covers, since every address is compared after unmapping.
    const writtenAsIpv6 =
      isIP((addressPart ?? "").replace(/^\[|\]$/g, "")) === 6;
    const mapped = family === 4 && writtenAsIpv6;
    const max = family === 4 && !mapped ? 32 : 128;
    const written = prefixPart === undefined ? max : Number(prefixPart);
    const prefix = mapped ? written - 96 : written;
    if (
      !address ||
      extra !== undefined ||
      (prefixPart !== undefined && !/^\d+$/.test(prefixPart)) ||
      !Number.isInteger(written) ||
      written > max ||
      prefix < 0
    ) {
      throw new Error(
        `TRUSTED_PROXIES must list addresses or CIDR ranges (like 10.42.0.0/16 or 2400:cb00::/32) and the word "private", got "${entry}". It decides which proxies may name the client, so an entry that cannot be read is not something to guess at.`,
      );
    }
    ranges.push([address, prefix]);
  }
  return new TrustedProxies(ranges, entries);
}

// NOTE: The only thing in a request reliably written by our own proxy is the entry a proxy APPENDS
// to X-Forwarded-For. Headers like `cf-connecting-ip` and `x-real-ip` are set by SOME proxies, and a
// proxy that does not manage a header forwards it verbatim, so on a generic Traefik/nginx deployment
// a client can send `CF-Connecting-IP: <anything>` and, if we prefer it, name its own rate-limit
// bucket (measured on an earlier version of this file: a total bypass of every limiter).
//
// So this walks X-Forwarded-For from the right, skipping every entry a trusted proxy wrote, like
// nginx `real_ip_recursive` and Express `trust proxy` by subnet. The first entry outside the trusted
// list is the client: a client can prepend to the header but never append, so nothing it writes can
// sit to the right of the hop our proxies recorded. That makes the answer independent of how many
// proxies there are, so Cloudflare can be switched on and off in DNS without touching the app.
//
// An entry that is not an address breaks the chain: nothing past it can be attributed to a trusted
// proxy, so the walk returns nothing and the caller falls back to the peer, which over-groups rather
// than handing the client the key (fazer-ai-hub#630). A chain where every entry is trusted yields the
// leftmost one, the client on the private network itself.
export function walkForwardedFor(
  request: Request,
  trusted: TrustedProxies,
): string | undefined {
  const chain = request.headers
    .get("x-forwarded-for")
    ?.split(",")
    .map((hop) => hop.trim());
  // NOTE: An empty entry in the middle is a missing hop, and it breaks the chain below like any
  // other value that is not an address. Only a header with nothing in it is no chain at all.
  if (!chain || chain.every((hop) => hop === "")) return undefined;
  let leftmost: string | undefined;
  for (let index = chain.length - 1; index >= 0; index--) {
    const address = canonicalAddress(chain[index]);
    if (!address) return undefined;
    if (!trusted.has(address)) return address;
    leftmost = address;
  }
  return leftmost;
}

// NOTE: fullstack-master#802. The resolver from before TRUSTED_PROXIES, kept for an installation that only sets
// TRUSTED_PROXY_HOPS: the client is the entry `hops` from the right. A chain shorter than that, or
// an entry there that is not an address, falls back to the peer, and the key comes out in the one
// spelling like every other path.
export function countForwardedHops(
  request: Request,
  hops: number,
): string | undefined {
  const chain = request.headers
    .get("x-forwarded-for")
    ?.split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  if (!chain?.length) return undefined;
  const index = chain.length - hops;
  return index >= 0 ? canonicalAddress(chain[index]) : undefined;
}

// `trustProxy` mirrors config.trustProxy: false ignores the header, true believes the peer whatever
// it is, and "auto" (the default) believes it only when the peer is in the trusted list, which by
// default is the private ranges. A request arriving straight from the internet cannot have a private
// source address, so auto is safe on a directly reachable app and right behind a local proxy.
export function resolveClientIp({
  request,
  peer,
  trustProxy,
  trusted,
  legacyHops,
}: {
  request: Request;
  peer: string | undefined;
  trustProxy: boolean | "auto";
  trusted: TrustedProxies;
  legacyHops?: number;
}): string {
  const peerAddress = canonicalAddress(peer);
  const believed =
    trustProxy === true || (trustProxy === "auto" && trusted.has(peerAddress));
  if (believed) {
    const forwarded =
      legacyHops === undefined
        ? walkForwardedFor(request, trusted)
        : countForwardedHops(request, legacyHops);
    if (forwarded) return forwarded;
  }
  // NOTE: Falls back to the peer rather than to a constant, so a trusted proxy that forgets to
  // forward anything degrades to one bucket per proxy instead of one bucket named "unknown".
  return peerAddress ?? "unknown";
}
