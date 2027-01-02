import dns from "node:dns/promises";
import { connect, isIP, type Socket } from "node:net";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md, "Addresses"), from fazer-ai/meetings. The app makes
// requests to an address a person typed. Unchecked, one to 127.0.0.1, to the server's own network or to
// the cloud's metadata service (169.254.169.254) would have the app read or touch what only it reaches
// (SSRF). The address is checked when it is saved and before every request, with the name resolved each
// time, since a name can start pointing somewhere else. The request then connects to the address that
// was checked instead of resolving the name again, which is why the check answers an `OutboundTarget`,
// that only `fetchOutbound` takes, and not a URL `fetch` would accept.

export type OutboundUrlProblem =
  "invalid" | "scheme" | "credentials" | "private_address" | "unresolvable";

export class OutboundUrlError extends Error {
  constructor(readonly problem: OutboundUrlProblem) {
    super(`URL refused: ${problem}`);
  }
}

export type AllowedHost = { host: string; port: string | null };

export type OutboundPolicy = {
  // NOTE: production takes https only.
  production: boolean;
  // NOTE: what the operator lets through whatever it resolves to, over http too (WEBHOOK_ALLOWED_HOSTS).
  allowedHosts: readonly AllowedHost[];
};

export type OutboundTarget = {
  url: URL;
  // NOTE: the checked addresses, in DNS order. Empty with no name to pin: a literal address, or a host
  // the operator lets through.
  addresses: string[];
};

type Resolver = (host: string) => Promise<string[]>;

const resolveAll: Resolver = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => n >= 0 && n <= 255)
    ? parts
    : null;
}

function privateIpv4([a, b, c]: number[]): boolean {
  if (a === undefined || b === undefined) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

// NOTE: an address that is not of the public internet: loopback, private networks, link-local (the cloud's
// metadata included), CGNAT, multicast and reserved, in IPv4 and IPv6 (an embedded IPv4 too).
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = ipv4Parts(ip);
  if (v4) return privateIpv4(v4);
  if (isIP(ip) !== 6) return true;
  const hextets = expandIpv6(ip);
  if (!hextets) return true;
  const [h0 = 0, h1 = 0, , , , h5 = 0, h6 = 0, h7 = 0] = hextets;
  const zeros = (from: number, to: number) =>
    hextets.slice(from, to).every((h) => h === 0);
  // NOTE: ::ffff:0:0/96 and 64:ff9b::/96 (public NAT64) lead to the IPv4 they carry.
  if (
    (zeros(0, 5) && h5 === 0xffff) ||
    (h0 === 0x64 && h1 === 0xff9b && zeros(2, 6))
  )
    return privateIpv4([h6 >> 8, h6 & 0xff, h7 >> 8]);
  // NOTE: only 2000::/3 is global unicast. The rest (loopback, ::/96, local NAT64, ULA, link-local,
  // multicast) is never of the public internet. The exceptions inside it are IANA's: 2001::/23 (IETF
  // protocols, Teredo among them), 2001:db8::/32 and 3fff::/20 (documentation) and 6to4.
  return (
    (h0 & 0xe000) !== 0x2000 ||
    (h0 === 0x2001 && (h1 < 0x200 || h1 === 0xdb8)) ||
    h0 === 0x2002 ||
    (h0 === 0x3fff && h1 < 0x1000)
  );
}

function expandIpv6(ip: string): number[] | null {
  const hex = ip
    .replace(/%.*$/, "")
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
      [+a * 256 + +b, +c * 256 + +d].map((n) => n.toString(16)).join(":"),
    );
  const [head = "", tail] = hex.split("::");
  const parse = (s: string) =>
    s ? s.split(":").map((h) => Number.parseInt(h, 16)) : [];
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : missing < 0) return null;
  const all = [...left, ...Array(Math.max(0, missing)).fill(0), ...right];
  return all.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff)
    ? all
    : null;
}

const portOf = (url: URL) =>
  url.port || (url.protocol === "https:" ? "443" : "80");

function letThrough(url: URL, policy: OutboundPolicy): boolean {
  const host = url.hostname.toLowerCase();
  return policy.allowedHosts.some(
    (allowed) =>
      allowed.host === host &&
      (allowed.port === null || allowed.port === portOf(url)),
  );
}

// NOTE: the operator's list (WEBHOOK_ALLOWED_HOSTS), comma-separated `host` or `host:port`. Anything
// else fails the boot: an entry that matches nothing would read as a receiver that is down.
export function parseAllowedHosts(raw: string | undefined): AllowedHost[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const refused = () =>
        new Error(
          `WEBHOOK_ALLOWED_HOSTS: "${entry}" is not a host or host:port`,
        );
      if (!/^(\[[0-9a-f:.]+\]|[^\s/@?#:[\]]+)(:\d{1,5})?$/i.test(entry))
        throw refused();
      const port = entry.match(/:(\d+)$/)?.[1] ?? null;
      if (port !== null && (Number(port) < 1 || Number(port) > 65_535))
        throw refused();
      try {
        const { hostname } = new URL(`http://${entry}`);
        return {
          host: hostname.toLowerCase(),
          port: port === null ? null : String(Number(port)),
        };
      } catch {
        throw refused();
      }
    });
}

// NOTE: the shape alone: http or https, no user or password. Resolves nothing.
export function parseOutboundUrl(raw: string, policy: OutboundPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new OutboundUrlError("invalid");
  }
  const http =
    url.protocol === "http:" && (!policy.production || letThrough(url, policy));
  if (url.protocol !== "https:" && !http) throw new OutboundUrlError("scheme");
  if (url.username || url.password) throw new OutboundUrlError("credentials");
  if (!url.hostname) throw new OutboundUrlError("invalid");
  return url;
}

// NOTE: the whole check: the shape, and every address the name resolves to now. The request is made by
// handing the answer to `fetchOutbound`.
export async function assertOutboundUrl(
  raw: string,
  policy: OutboundPolicy,
  resolve: Resolver = resolveAll,
): Promise<OutboundTarget> {
  const url = parseOutboundUrl(raw, policy);
  if (letThrough(url, policy)) return { url, addresses: [] };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new OutboundUrlError("private_address");
    return { url, addresses: [] };
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new OutboundUrlError("unresolvable");
  }
  if (!addresses.length) throw new OutboundUrlError("unresolvable");
  if (addresses.some(isPrivateAddress))
    throw new OutboundUrlError("private_address");
  return { url, addresses };
}

// NOTE: how long an address waits alone before the next is tried alongside it.
const NEXT_ADDRESS_MS = 250;
// NOTE: how much of the request's time choosing between addresses may take.
const CHOOSE_ADDRESS_MS = 3_000;

// NOTE: of a name's addresses, the first that accepts a connection on the port. It only opens and closes
// it: the request goes out afterwards, once, to the one chosen, since trying the request on each could
// deliver it twice. With none in time it answers the first, and `fetch` gives the error.
export async function reachableAddress(
  addresses: string[],
  port: number,
  signal?: AbortSignal | null,
  open: (to: { host: string; port: number }) => Socket = connect,
): Promise<string> {
  const [first = ""] = addresses;
  if (addresses.length < 2) return first;
  return new Promise((resolve) => {
    const sockets: Socket[] = [];
    let next = 0;
    let failed = 0;
    let stagger: ReturnType<typeof setTimeout> | undefined;
    const settle = (address: string) => {
      clearTimeout(stagger);
      clearTimeout(limit);
      signal?.removeEventListener("abort", giveUp);
      for (const socket of sockets) socket.destroy();
      resolve(address);
    };
    const giveUp = () => settle(first);
    const limit = setTimeout(giveUp, CHOOSE_ADDRESS_MS);
    const tryNext = () => {
      const host = addresses[next++];
      if (host === undefined) return;
      const socket = open({ host, port });
      sockets.push(socket);
      socket.once("connect", () => settle(host));
      socket.on("error", () => {
        failed++;
        if (failed === addresses.length) giveUp();
      });
      stagger = setTimeout(tryNext, NEXT_ADDRESS_MS);
    };
    if (signal?.aborted) return giveUp();
    signal?.addEventListener("abort", giveUp, { once: true });
    tryNext();
  });
}

// NOTE: whether `fetch` would send this URL through a proxy of the environment, by the rules Bun
// documents. Decided by the name, as `NO_PROXY` is written, so before the address is pinned.
export function goesThroughProxy(url: URL): boolean {
  const env = (name: string) =>
    process.env[name] || process.env[name.toUpperCase()] || "";
  const proxy = env(`${url.protocol.slice(0, -1)}_proxy`) || env("all_proxy");
  // NOTE: Bun ignores a proxy of another kind, such as socks5://, and connects directly.
  if (!proxy || /^(?!https?:)[a-z][a-z0-9+.-]*:\/\//i.test(proxy)) return false;
  const host = url.hostname.replace(/\.$/, "");
  const port = portOf(url);
  return !env("no_proxy")
    .toLowerCase()
    .split(/[\s,]+/)
    .some((entry) => {
      if (entry === "*") return true;
      const [name = "", onlyPort] = entry
        .replace(/^\*?\./, "")
        .replace(/\.(?=:|$)/, "")
        .split(":");
      return (
        name !== "" &&
        (!onlyPort || onlyPort === port) &&
        (host === name || host.endsWith(`.${name}`))
      );
    });
}

// NOTE: `fetch` to a checked target. The URL carries the address in the name's place, so there is no
// second resolution; the name stays in `Host` and in TLS, which checks the certificate against it. With a
// proxy of the environment doing the connecting, the request goes to it by the name, as its rules are
// written. Redirects are never followed: they would lead to an address nobody checked.
export async function fetchOutbound(
  { url, addresses }: OutboundTarget,
  init: Omit<RequestInit, "headers" | "redirect"> & {
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  if (!addresses.length || goesThroughProxy(url))
    return fetch(url, { ...init, redirect: "manual" });
  const secure = url.protocol === "https:";
  const address = await reachableAddress(
    addresses,
    Number(url.port) || (secure ? 443 : 80),
    init.signal,
  );
  const pinned = new URL(url);
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return fetch(pinned, {
    ...init,
    redirect: "manual",
    // NOTE: without this Bun would judge NO_PROXY again, by the address this time.
    proxy: false,
    headers: { ...init.headers, host: url.host },
    ...(secure ? { tls: { serverName: url.hostname } } : {}),
  } as RequestInit);
}
