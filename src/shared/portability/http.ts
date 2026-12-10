// NOTE: What the importers' clients share (docs/portability.md 5.2 and 9): where a page is staged,
// which addresses a download may never reach, and a body read under a byte limit. No request is sent
// from here; each source's client is still the only way out to the network, and the fence test holds
// every importer folder to that.

export interface SourceStaging {
  read(key: string): Promise<Uint8Array | null>;
  write(key: string, bytes: Uint8Array): Promise<void>;
}

export function memoryStaging(): SourceStaging & { keys(): string[] } {
  const store = new Map<string, Uint8Array>();
  return {
    read: async (key) => store.get(key) ?? null,
    write: async (key, bytes) => {
      store.set(key, bytes);
    },
    keys: () => [...store.keys()],
  };
}

// NOTE: Loopback, private, link-local, carrier-grade NAT and unspecified, IPv4 and IPv6. An IPv6
// address is expanded to its eight groups first, so every spelling of the same address is one
// answer, and one carrying an IPv4 (mapped `::ffff:0:0/96`, compatible `::/96`, NAT64 `64:ff9b::/96`)
// is judged by that IPv4. Anything that does not parse as an address is internal: the check fails
// closed.
export function isInternalAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = ipv4Octets(a);
  if (v4) return isInternalIpv4(v4);
  const groups = ipv6Groups(a);
  if (!groups) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
    groups;
  const embedded = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  const upperZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (upperZero && g5 === 0xffff) return isInternalIpv4(embedded);
  if (upperZero && g5 === 0) {
    if (g6 === 0 && g7 <= 1) return true;
    return isInternalIpv4(embedded);
  }
  if (
    g0 === 0x64 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  )
    return isInternalIpv4(embedded);
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80;
}

function ipv4Octets(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p)))
    return null;
  const octets = parts.map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

function isInternalIpv4([x = 0, y = 0]: number[]): boolean {
  return (
    x === 0 ||
    x === 10 ||
    x === 127 ||
    (x === 100 && y >= 64 && y <= 127) ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168)
  );
}

function ipv6Groups(text: string): number[] | null {
  const zone = text.indexOf("%");
  let rest = zone >= 0 ? text.slice(0, zone) : text;
  const tail: number[] = [];
  const lastColon = rest.lastIndexOf(":");
  const dotted = ipv4Octets(rest.slice(lastColon + 1));
  if (dotted) {
    const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = dotted;
    tail.push((o0 << 8) | o1, (o2 << 8) | o3);
    // NOTE: `::ffff:1.2.3.4` keeps `::ffff`; `::1.2.3.4` and `a::1.2.3.4` keep their `::`.
    rest = rest.slice(0, lastColon);
    if (rest.endsWith(":")) rest += ":";
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const parse = (half: string) =>
    half === ""
      ? []
      : half
          .split(":")
          .map((g) =>
            /^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN,
          );
  const head = parse(halves[0] ?? "");
  const end = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const filled = head.length + end.length + tail.length;
  if (halves.length === 1 && filled !== 8) return null;
  if (halves.length === 2 && filled > 7) return null;
  const groups = [...head, ...Array(8 - filled).fill(0), ...end, ...tail];
  return groups.every((g) => Number.isInteger(g)) ? groups : null;
}

// NOTE: A body read chunk by chunk and cut the moment it passes the limit, so an oversized file is
// never held whole; a `Content-Length` over the limit is refused before reading.
export async function readBounded(
  response: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
