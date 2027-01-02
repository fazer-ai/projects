import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  assertOutboundUrl,
  fetchOutbound,
  isPrivateAddress,
  type OutboundPolicy,
  OutboundUrlError,
  parseAllowedHosts,
  reachableAddress,
} from "@/api/lib/outbound-url";

const DEV: OutboundPolicy = { production: false, allowedHosts: [] };
const PROD: OutboundPolicy = { production: true, allowedHosts: [] };

const resolveTo =
  (...addresses: string[]) =>
  async () =>
    addresses;

async function problem(
  raw: string,
  policy: OutboundPolicy,
  resolve = resolveTo("93.184.216.34"),
) {
  try {
    await assertOutboundUrl(raw, policy, resolve);
    return null;
  } catch (error) {
    if (error instanceof OutboundUrlError) return error.problem;
    throw error;
  }
}

describe("isPrivateAddress", () => {
  test("refuses what the server reaches and the internet does not", () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.8",
      "192.0.2.10",
      "::ffff:192.0.2.10",
      "64:ff9b::192.0.0.8",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fd00::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe",
      "2001::1",
      "2001:db8::1",
      "2002:7f00:1::",
      "::7f00:1",
      "::808:808",
      "::8.8.8.8",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::808:808",
      "64:ff9b:1:ffff::8.8.8.8",
      "100::1",
      "1fff:ffff::1",
      "4000::1",
      "5f00::1",
      "fec0::1",
      "2001:1ff:ffff::1",
      "3fff:fff:ffff::1",
      "[::1]",
      "not an ip",
    ])
      expect({ ip, private: isPrivateAddress(ip) }).toEqual({
        ip,
        private: true,
      });
  });

  test("takes a public address, next to the refused ranges too", () => {
    for (const ip of [
      "8.8.8.8",
      "192.0.66.2",
      "::ffff:192.0.66.2",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.0.1",
      "172.32.0.1",
      "169.253.0.1",
      "198.20.0.1",
      "223.255.255.255",
      "2606:4700:4700::1111",
      "::ffff:8.8.8.8",
      "64:ff9b::808:808",
      "64:ff9b::8.8.8.8",
      "2001:4860::8888",
      "2000::1",
      "2001:200::1",
      "2001:db7::1",
      "2001:db9::1",
      "2003::1",
      "3fff:1000::1",
      "2804:14C:0:0:0:0:0:1",
    ])
      expect({ ip, private: isPrivateAddress(ip) }).toEqual({
        ip,
        private: false,
      });
  });
});

describe("assertOutboundUrl", () => {
  test("production takes https only, and http too outside it", async () => {
    expect(await problem("http://hooks.example.com/x", PROD)).toBe("scheme");
    expect(await problem("https://hooks.example.com/x", PROD)).toBeNull();
    expect(await problem("http://hooks.example.com/x", DEV)).toBeNull();
    expect(await problem("ftp://hooks.example.com/x", DEV)).toBe("scheme");
    expect(await problem("file:///etc/passwd", DEV)).toBe("scheme");
  });

  test("a malformed URL and a user and password in it are refused", async () => {
    expect(await problem("not a url", DEV)).toBe("invalid");
    expect(await problem("https://user:pw@hooks.example.com/", DEV)).toBe(
      "credentials",
    );
  });

  test("a name that resolves to an internal address is refused, with a public one beside it too", async () => {
    expect(
      await problem("https://127.0.0.1.nip.io/", PROD, resolveTo("127.0.0.1")),
    ).toBe("private_address");
    expect(
      await problem(
        "https://mixed.example.com/",
        PROD,
        resolveTo("93.184.216.34", "10.0.0.5"),
      ),
    ).toBe("private_address");
  });

  test("a literal address does not go through the DNS", async () => {
    const never = async () => {
      throw new Error("should not resolve");
    };
    expect(await problem("https://169.254.169.254/latest", PROD, never)).toBe(
      "private_address",
    );
    expect(await problem("https://[::ffff:127.0.0.1]/", PROD, never)).toBe(
      "private_address",
    );
    expect(await problem("https://8.8.8.8/", PROD, never)).toBeNull();
  });

  test("a name that does not resolve is refused", async () => {
    const nx = async () => {
      throw new Error("ENOTFOUND");
    };
    expect(await problem("https://nada.invalid/", PROD, nx)).toBe(
      "unresolvable",
    );
    expect(await problem("https://vazio.example/", PROD, resolveTo())).toBe(
      "unresolvable",
    );
  });

  test("what the operator lets through goes to an internal address, over http, in production too", async () => {
    const local = resolveTo("127.0.0.1");
    const policy = (production: boolean, hosts: string): OutboundPolicy => ({
      production,
      allowedHosts: parseAllowedHosts(hosts),
    });
    for (const production of [true, false]) {
      expect(
        await problem(
          "http://n8n:5678/hook",
          policy(production, "n8n:5678"),
          local,
        ),
      ).toBeNull();
      expect(
        await problem("https://N8N/hook", policy(production, "n8n"), local),
      ).toBeNull();
      expect(
        await problem(
          "https://n8n:5679/hook",
          policy(production, "n8n:5678"),
          local,
        ),
      ).toBe("private_address");
      expect(
        await problem(
          "https://user:pw@n8n/hook",
          policy(production, "n8n"),
          local,
        ),
      ).toBe("credentials");
    }
    expect(
      await problem("http://n8n:5679/hook", policy(true, "n8n:5678"), local),
    ).toBe("scheme");
    expect(
      await problem("https://x.n8n/hook", policy(true, "n8n"), local),
    ).toBe("private_address");
    // The default port counts as the port it is.
    expect(
      await problem("http://n8n/hook", policy(true, "n8n:80"), local),
    ).toBeNull();
  });
});

describe("parseAllowedHosts", () => {
  test("reads hosts with and without a port", () => {
    expect(
      parseAllowedHosts(" n8n:5678, Hooks.Example.com ,,[::1]:80"),
    ).toEqual([
      { host: "n8n", port: "5678" },
      { host: "hooks.example.com", port: null },
      { host: "[::1]", port: "80" },
    ]);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });

  test("anything that is not a host fails, naming itself", () => {
    for (const entry of [
      "http://n8n:5678",
      "n8n/path",
      "user@n8n",
      "n8n:0",
      "n8n:99999",
      "n8n:porta",
      "*.example.com/",
    ])
      expect(() => parseAllowedHosts(`ok, ${entry}`)).toThrow(entry);
  });
});

describe("fetchOutbound", () => {
  const domFetch = globalThis.fetch;
  type Sent = RequestInit & { tls?: { serverName?: string } };
  let sent: { url: string; init: Sent }[] = [];
  const record = () => {
    sent = [];
    globalThis.fetch = (async (url: URL, init: Sent) => {
      sent.push({ url: String(url), init });
      return new BunResponse("ok");
    }) as unknown as typeof fetch;
  };
  beforeEach(record);
  afterEach(() => {
    globalThis.fetch = domFetch;
  });

  const checked = (raw: string, ...addresses: string[]) =>
    assertOutboundUrl(raw, DEV, resolveTo(...addresses));

  test("goes to the checked address, with the name in Host and in TLS", async () => {
    await fetchOutbound(
      await checked("https://hooks.example.com:8443/a?x=1", "93.184.216.34"),
      { method: "POST", body: "b", headers: { "x-a": "1" } },
    );
    expect(sent).toEqual([
      {
        url: "https://93.184.216.34:8443/a?x=1",
        init: {
          method: "POST",
          body: "b",
          redirect: "manual",
          proxy: false,
          headers: { "x-a": "1", host: "hooks.example.com:8443" },
          tls: { serverName: "hooks.example.com" },
        } as Sent,
      },
    ]);
  });

  test("an IPv6 address goes into the URL in brackets", async () => {
    await fetchOutbound(
      await checked("http://hooks.example.com/", "2606:4700:4700::1111"),
    );
    expect(sent[0]?.url).toBe("http://[2606:4700:4700::1111]/");
  });

  test("a literal address and an allowed host go as they are, following no redirect", async () => {
    await fetchOutbound(await checked("https://8.8.8.8/x"));
    await fetchOutbound(
      await assertOutboundUrl("http://localhost:9/x", {
        production: false,
        allowedHosts: parseAllowedHosts("localhost:9"),
      }),
    );
    expect(sent).toEqual([
      { url: "https://8.8.8.8/x", init: { redirect: "manual" } },
      { url: "http://localhost:9/x", init: { redirect: "manual" } },
    ]);
  });

  test("with a proxy in the environment, only what goes through it goes by the name", async () => {
    const proxied = async (env: Record<string, string>, raw: string) => {
      record();
      const before = { ...process.env };
      Object.assign(process.env, env);
      try {
        await fetchOutbound(await checked(raw, "93.184.216.34"));
      } finally {
        for (const name of Object.keys(env)) {
          if (before[name] === undefined) delete process.env[name];
          else process.env[name] = before[name];
        }
      }
      return new URL(sent[0]?.url ?? "").hostname !== "93.184.216.34";
    };
    const HTTPS_PROXY = "http://proxy.example.com:3128";
    const url = "https://hooks.example.com/";
    expect(await proxied({ HTTPS_PROXY }, url)).toBe(true);
    expect(await proxied({ ALL_PROXY: HTTPS_PROXY }, url)).toBe(true);
    expect(await proxied({ HTTPS_PROXY }, "http://hooks.example.com/")).toBe(
      false,
    );
    expect(await proxied({ ALL_PROXY: "socks5://proxy:1080" }, url)).toBe(
      false,
    );
    for (const [NO_PROXY, through] of [
      ["*", false],
      ["other.com, .example.com", false],
      ["hooks.example.com.", false],
      ["hooks.example.com:443", false],
      ["hooks.example.com:8443", true],
      ["ooks.example.com", true],
      ["10.0.0.0/8", true],
    ] as const)
      expect({
        NO_PROXY,
        through: await proxied({ HTTPS_PROXY, NO_PROXY }, url),
      }).toEqual({ NO_PROXY, through });
  });

  test("with one of the addresses closed the request arrives by the other, and unanswered it is not sent again", async () => {
    globalThis.fetch = BunFetch;
    let received = 0;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          received++;
          socket.end();
        },
      },
    });
    const url = new URL(`http://hooks.example.com:${server.port}/`);
    try {
      for (const addresses of [
        ["::1", "127.0.0.1"],
        ["127.0.0.1", "::1"],
      ]) {
        received = 0;
        await expect(
          fetchOutbound({ url, addresses }, { method: "POST", body: "b" }),
        ).rejects.toThrow();
        expect(received).toBe(1);
      }
    } finally {
      server.stop(true);
    }
  });
});

describe("reachableAddress", () => {
  class FakeSocket extends EventEmitter {
    destroyed = false;
    destroy() {
      this.destroyed = true;
    }
  }
  // NOTE: sockets that accept, refuse or never answer, by address.
  const network = (
    behavior: Record<string, "accept" | "refuse" | "silent">,
  ) => {
    const opened: FakeSocket[] = [];
    const open = ({ host }: { host: string }) => {
      const socket = new FakeSocket();
      opened.push(socket);
      queueMicrotask(() => {
        if (behavior[host] === "accept") socket.emit("connect");
        if (behavior[host] === "refuse") socket.emit("error", new Error());
      });
      return socket;
    };
    return { open: open as never, opened };
  };

  test("an address that never answers does not hold the next, and no connection stays open", async () => {
    const { open, opened } = network({ a: "silent", b: "accept" });
    expect(await reachableAddress(["a", "b"], 80, null, open)).toBe("b");
    expect(opened.map((s) => s.destroyed)).toEqual([true, true]);
  });

  test("when all refuse, or the request runs out of time, the first stays", async () => {
    const refused = network({ a: "refuse", b: "refuse" });
    const started = performance.now();
    expect(await reachableAddress(["a", "b"], 80, null, refused.open)).toBe(
      "a",
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    const silent = network({ a: "silent", b: "silent" });
    const controller = new AbortController();
    const choice = reachableAddress(
      ["a", "b"],
      80,
      controller.signal,
      silent.open,
    );
    const aborted = performance.now();
    controller.abort();
    expect(await choice).toBe("a");
    expect(performance.now() - aborted).toBeLessThan(1_000);
    expect(silent.opened.every((s) => s.destroyed)).toBe(true);
  });
});
