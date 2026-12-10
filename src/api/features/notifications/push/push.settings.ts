// Web Push settings (fazer-ai/projects#705, docs/notifications.md). The channel exists only with the
// three VAPID variables; with none of them it is off and hidden, and with some but not all the
// server refuses to boot naming what is missing, since a half-configured channel would subscribe
// browsers it can never deliver to.

export interface PushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
  // NOTE: the push services a subscription may point at. The server POSTs to the endpoint a browser
  // handed it, so an endpoint is a URL a signed-in person chose: without this list, any account could
  // make the server call an address of its network (SSRF). `*.example.com` matches subdomains only.
  endpointHosts: string[];
}

export interface PushEnv {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  WEB_PUSH_ENDPOINT_HOSTS?: string;
}

// NOTE: the push services of the browsers that ship Web Push: Chrome and Edge's FCM, Firefox's
// autopush, Edge's WNS and Safari's APNs web push.
export const DEFAULT_PUSH_ENDPOINT_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.push.services.mozilla.com",
  "*.notify.windows.com",
  "*.push.apple.com",
];

const HOST_RE =
  /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function base64UrlBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(normalized), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function parseHosts(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "")
    return [...DEFAULT_PUSH_ENDPOINT_HOSTS];
  const hosts = raw
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  for (const host of hosts) {
    if (!HOST_RE.test(host)) {
      throw new Error(
        `WEB_PUSH_ENDPOINT_HOSTS: "${host}" is not a host name (a name, or *.name for its subdomains; no scheme, port or path).`,
      );
    }
  }
  return hosts;
}

export function parsePushConfig(env: PushEnv): PushConfig | null {
  // NOTE: the `=` padding stripped: valid base64url either way, but web-push refuses padded keys,
  // so a padded pair would let browsers subscribe and fail every delivery (Codex r8 on #758).
  const publicKey = (env.VAPID_PUBLIC_KEY ?? "").trim().replace(/=+$/, "");
  const privateKey = (env.VAPID_PRIVATE_KEY ?? "").trim().replace(/=+$/, "");
  const subject = (env.VAPID_SUBJECT ?? "").trim();
  const set = {
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_SUBJECT: subject,
  };
  const missing = Object.entries(set)
    .filter(([, value]) => value === "")
    .map(([name]) => name);
  if (missing.length === 3) return null;
  if (missing.length > 0) {
    throw new Error(
      `Web Push needs VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together; missing ${missing.join(", ")}. Leave all three empty to turn the channel off.`,
    );
  }
  const pub = base64UrlBytes(publicKey);
  if (pub?.length !== 65 || pub[0] !== 4) {
    throw new Error(
      "VAPID_PUBLIC_KEY must be an uncompressed P-256 public key in base64url (65 bytes), as `bunx web-push generate-vapid-keys` prints it.",
    );
  }
  const priv = base64UrlBytes(privateKey);
  if (priv?.length !== 32) {
    throw new Error(
      "VAPID_PRIVATE_KEY must be a P-256 private key in base64url (32 bytes), as `bunx web-push generate-vapid-keys` prints it.",
    );
  }
  if (
    !/^mailto:[^\s@]+@[^\s@]+$/.test(subject) &&
    !/^https:\/\/\S+$/.test(subject)
  ) {
    throw new Error(
      `VAPID_SUBJECT must be a mailto: address or an https: URL the push services can reach the operator at, got "${subject}".`,
    );
  }
  return {
    publicKey,
    privateKey,
    subject,
    endpointHosts: parseHosts(env.WEB_PUSH_ENDPOINT_HOSTS),
  };
}

function hostAllowed(host: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) =>
    pattern.startsWith("*.")
      ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
      : host === pattern,
  );
}

// NOTE: whether the server may POST to this endpoint: https, no credentials in the URL, and a host
// on the list. https in every environment, because web-push always speaks TLS: an http endpoint
// would fail every delivery until the subscription is disabled (Codex r2 on #758). The port is not
// checked: the push services answer on 443, and a fake one in a test needs its own.
export function pushEndpointAllowed(
  endpoint: string,
  config: Pick<PushConfig, "endpointHosts">,
): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // NOTE: only the canonical spelling, so the endpoint stored is the one web-push sends to, read by the
  // same WHATWG parser as here (since web-push 4.0.0; 3.x read it with the legacy `url.parse`, which
  // took `https://127.0.0.1%2epush.services.mozilla.com/` for 127.0.0.1, Codex r6 on #758). The
  // endpoints browsers hand out are canonical already.
  if (url.href !== endpoint) return false;
  if (url.username || url.password) return false;
  return hostAllowed(url.hostname.toLowerCase(), config.endpointHosts);
}
