// Resolving the address a request "came from" is a trust decision, not a lookup: every candidate
// header is attacker-controlled unless a proxy we trust overwrote it. Getting it wrong in either
// direction breaks the rate limiters that key on the result — trust a header nobody sanitizes and a
// client picks its own bucket (unlimited attempts, or poisoning someone else's); ignore one that a
// real proxy set and EVERY client collapses into a single bucket, which for the credential budget is
// a site-wide login outage rather than a limit.

// NOTE: The ranges a local reverse proxy actually connects from: loopback, the three RFC 1918
// blocks, link-local (RFC 3927), plus the IPv6 equivalents. A Docker bridge is 172.17-ish, so it
// falls in the RFC 1918 block.
const PRIVATE_IPV4 =
  /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

export function isPrivateAddress(address: string | undefined | null): boolean {
  if (!address) return false;
  const value = address.trim().toLowerCase();
  // NOTE: Bun reports an IPv4 peer on a dual-stack socket as `::ffff:127.0.0.1`, so the mapped form
  // has to be unwrapped before the IPv4 test or every containerized deployment reads as public.
  const unmapped = value.startsWith("::ffff:") ? value.slice(7) : value;
  if (PRIVATE_IPV4.test(unmapped)) return true;
  if (unmapped === "::1" || unmapped === "::") return true;
  // fc00::/7 (unique local) and fe80::/10 (link-local).
  return /^f[cd]/.test(unmapped) || /^fe[89ab]/.test(unmapped);
}

// NOTE: Only ONE thing in a request is reliably written by our own proxy: the entry a proxy APPENDS
// to X-Forwarded-For. Everything else is a guess at a name — `cf-connecting-ip`, `x-real-ip` and
// friends are set by SOME proxies, and a proxy that does not manage a header forwards it verbatim,
// so on a generic Traefik/nginx deployment a client can send `CF-Connecting-IP: <anything>` and, if
// we prefer it, name its own rate-limit bucket. Measured on the previous version of this file: three
// requests rotating that header produced three different keys while the proxy-written X-Forwarded-For
// entry naming the real client was ignored — a total bypass of every limiter.
//
// So this counts hops instead of trusting names. `hops` is how many proxies sit between the client
// and us: with the usual single proxy the LAST entry is the one it wrote (a client that sends
// `X-Forwarded-For: 1.2.3.4` only turns the list into `1.2.3.4, <real client>`, and can prepend but
// never append). With Cloudflare in front of that proxy the last entry is Cloudflare, so hops is 2.
// A chain shorter than `hops` means the configuration and the topology disagree; that returns
// nothing and the caller falls back to the peer, which over-groups rather than letting a client pick.
export function extractForwardedIp(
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
  return index >= 0 ? chain[index] : undefined;
}

// `trustProxy` mirrors config.trustProxy: true/false force the decision, "auto" derives it from the
// peer. Auto is the default because both explicit values are wrong somewhere the template actually
// ships: `false` breaks the documented Docker deployment (one bucket for the whole internet), and
// `true` lets anyone reachable without a proxy forge the header. A private peer IS the proxy case —
// a request arriving straight from the internet cannot have a private source address.
export function resolveClientIp({
  request,
  peer,
  trustProxy,
  hops,
}: {
  request: Request;
  peer: string | undefined;
  trustProxy: boolean | "auto";
  hops: number;
}): string {
  const trusted =
    trustProxy === "auto" ? isPrivateAddress(peer) : trustProxy === true;
  if (trusted) {
    const forwarded = extractForwardedIp(request, hops);
    if (forwarded) return forwarded;
  }
  // NOTE: Falls back to the peer rather than to a constant, so a trusted proxy that forgets to
  // forward anything degrades to one bucket per proxy instead of one bucket named "unknown".
  return peer ?? "unknown";
}
