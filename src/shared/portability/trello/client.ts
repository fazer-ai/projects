// NOTE: The one way from the Trello importer to the network (docs/portability.md 5.2 and 6.1). It
// sends GET only, refused in code before anything leaves the process, since the source is someone's
// live workspace and a reader has no business changing it; it stays under the token's 100 requests
// per 10 seconds, waits out a 429 by its `Retry-After`, and saves every page to the run's staging,
// so a retried parse reads the pages again instead of spending the rate limit twice. The `fetch` and
// the clock are injected, so tests drive it with a fake server and no wall clock.
// `tests/shared/portability/trello/network-fence.test.ts` fails on any other way out of this folder.

import { lookup } from "node:dns/promises";
import {
  isInternalAddress,
  memoryStaging,
  readBounded,
  type SourceStaging,
} from "@/shared/portability/http";

export { isInternalAddress, memoryStaging };
export type TrelloStaging = SourceStaging;

export const TRELLO_API = "https://api.trello.com";
export const TRELLO_WINDOW_MS = 10_000;
export const TRELLO_WINDOW_MAX = 100;
// NOTE: The window is held a little longer than 10 seconds: a request released exactly at the edge
// is the 101st in some 10 seconds as Trello's clock (or a coarser one) measures them.
export const TRELLO_WINDOW_MARGIN_MS = 250;
const MAX_RETRIES = 5;
const MAX_REDIRECTS = 5;
// NOTE: Hosts an uploaded file is served from; the credential is never sent anywhere else.
const CREDENTIAL_HOSTS = new Set(["api.trello.com", "trello.com"]);
// NOTE: Where a download may be redirected: Trello's own hosts and the storage and CDN domains its
// files are served from. Their DNS belongs to Trello, Atlassian and AWS, so no one importing a board
// can point one of them at an internal address between the check and the connection (DNS rebinding);
// the address check still runs on every hop.
const DOWNLOAD_DOMAINS = [
  "trello.com",
  "trellocdn.com",
  "amazonaws.com",
  "atlassian.com",
  "atl-paas.net",
];
export const TRELLO_DOWNLOAD_MAX = 250 * 1024 * 1024;

function isDownloadHost(host: string) {
  return DOWNLOAD_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

export class TrelloSizeError extends Error {
  constructor(
    readonly path: string,
    readonly maxBytes: number,
  ) {
    super(`${path} is larger than ${maxBytes} bytes`);
    this.name = "TrelloSizeError";
  }
}

export interface TrelloClientOptions {
  key: string;
  token: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  staging?: TrelloStaging;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
  // NOTE: The addresses a host resolves to, checked before every request of a download and at each
  // of its redirects (docs/portability.md section 9). Injected so tests resolve nothing.
  resolve?: (host: string) => Promise<string[]>;
}

export class TrelloAddressError extends Error {
  constructor(readonly url: string) {
    super(`refusing ${url}: it is not https, or its host is internal`);
    this.name = "TrelloAddressError";
  }
}

export class TrelloMethodError extends Error {
  constructor(method: string) {
    super(`the Trello client sends GET only, not ${method}`);
    this.name = "TrelloMethodError";
  }
}

export class TrelloHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`Trello answered ${status} for ${path}`);
    this.name = "TrelloHttpError";
  }
}

export class TrelloClient {
  private readonly sent: number[] = [];
  private readonly fetcher: NonNullable<TrelloClientOptions["fetch"]>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly resolve: (host: string) => Promise<string[]>;
  private queue: Promise<unknown> = Promise.resolve();
  requests = 0;

  constructor(private readonly options: TrelloClientOptions) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.baseUrl = options.baseUrl ?? TRELLO_API;
    this.resolve =
      options.resolve ??
      (async (host) =>
        (await lookup(host, { all: true })).map((r) => r.address));
  }

  // NOTE: Every request goes through here, and the method check is its first line.
  async request(
    method: string,
    path: string,
    query: Record<string, string> = {},
  ): Promise<Uint8Array> {
    if (method.toUpperCase() !== "GET") throw new TrelloMethodError(method);
    // NOTE: The key and token ride in the query, so the path must stay on the API's own origin: an
    // absolute or scheme-relative path would carry them anywhere.
    const url = new URL(path, this.baseUrl);
    if (url.origin !== new URL(this.baseUrl).origin)
      throw new Error(
        `refusing to send the Trello credential to ${url.origin}`,
      );
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    return this.fetchStaged(url, path, null);
  }

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    return JSON.parse(
      new TextDecoder().decode(await this.request("GET", path, query)),
    ) as T;
  }

  // NOTE: An uploaded file, through the `Authorization: OAuth` header (query-string credentials
  // stopped working in 2021), and only toward Trello's own hosts.
  // `maxBytes` is the plan's per-file limit, enforced while the body is read.
  async download(
    url: string,
    { maxBytes = TRELLO_DOWNLOAD_MAX }: { maxBytes?: number } = {},
  ): Promise<Uint8Array> {
    const target = new URL(url);
    if (target.protocol !== "https:" || !CREDENTIAL_HOSTS.has(target.hostname))
      throw new Error(
        `refusing to send the Trello credential to ${target.hostname}`,
      );
    return this.fetchStaged(target, target.pathname, maxBytes);
  }

  // NOTE: `download` is null for an API call, and the byte limit for a download.
  private async fetchStaged(
    url: URL,
    label: string,
    download: number | null,
  ): Promise<Uint8Array> {
    const stagingKey = `${url.pathname}?${[...url.searchParams]
      .sort()
      .map(([k, v]) => `${k}=${v}`)
      .join("&")}`;
    const staged = await this.options.staging?.read(stagingKey);
    if (staged) {
      // NOTE: A staged file is held to the limit of this call, not of the call that staged it.
      if (download !== null && staged.length > download)
        throw new TrelloSizeError(label, download);
      return staged;
    }
    const bytes = await this.serialized(() => this.send(url, label, download));
    await this.options.staging?.write(stagingKey, bytes);
    return bytes;
  }

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async send(
    url: URL,
    label: string,
    download: number | null,
  ): Promise<Uint8Array> {
    const header = download !== null;
    let target = url;
    // NOTE: Redirects are followed by hand. An API call is never redirected (its credential rides in
    // the query, so a redirect is an error); a download may be, to Trello's file storage, and each
    // hop is checked like the first: https, a host that resolves to no internal address, and the
    // OAuth header only while the host is Trello's own.
    for (let hop = 0; ; hop++) {
      if (header) await this.checkAddress(target);
      const response = await this.attempt(target, label, header);
      if (response.status < 300 || response.status >= 400)
        return download === null
          ? new Uint8Array(await response.arrayBuffer())
          : await readBounded(
              response,
              download,
              () => new TrelloSizeError(label, download),
            );
      const location = response.headers.get("Location");
      if (!header || !location || hop >= MAX_REDIRECTS)
        throw new TrelloHttpError(response.status, label);
      target = new URL(location, target);
    }
  }

  private async checkAddress(target: URL) {
    if (target.protocol !== "https:" || !isDownloadHost(target.hostname))
      throw new TrelloAddressError(target.toString());
    const addresses = await this.resolve(target.hostname);
    if (!addresses.length || addresses.some(isInternalAddress))
      throw new TrelloAddressError(target.toString());
  }

  private async attempt(
    target: URL,
    label: string,
    header: boolean,
  ): Promise<Response> {
    const credentialed = new URL(target);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (!header) {
      credentialed.searchParams.set("key", this.options.key);
      credentialed.searchParams.set("token", this.options.token);
    } else if (CREDENTIAL_HOSTS.has(target.hostname)) {
      headers.Authorization = `OAuth oauth_consumer_key="${this.options.key}", oauth_token="${this.options.token}"`;
    }
    for (let attempt = 0; ; attempt++) {
      await this.waitForWindow();
      this.sent.push(this.now());
      this.requests++;
      const response = await this.fetcher(credentialed.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
      });
      if (response.status === 429 && attempt < MAX_RETRIES) {
        await this.sleep(this.retryDelay(response.headers.get("Retry-After")));
        continue;
      }
      if (!response.ok && (response.status < 300 || response.status >= 400))
        throw new TrelloHttpError(response.status, label);
      return response;
    }
  }

  // NOTE: `Retry-After` is either seconds or an HTTP date (RFC 9110 10.2.3); a date is measured
  // against the injected clock. Missing or unreadable, 10 seconds, the length of Trello's window.
  private retryDelay(value: string | null): number {
    const trimmed = value?.trim() ?? "";
    if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
    const at = trimmed ? Date.parse(trimmed) : Number.NaN;
    if (Number.isFinite(at)) return Math.max(0, at - this.now());
    return TRELLO_WINDOW_MS;
  }

  // NOTE: A sliding window of the last 10 seconds: the 101st request waits until the oldest one
  // leaves it.
  private async waitForWindow() {
    while (true) {
      const now = this.now();
      while (
        this.sent.length &&
        (this.sent[0] ?? 0) <= now - TRELLO_WINDOW_MS - TRELLO_WINDOW_MARGIN_MS
      )
        this.sent.shift();
      if (this.sent.length < TRELLO_WINDOW_MAX) return;
      await this.sleep(
        (this.sent[0] ?? now) +
          TRELLO_WINDOW_MS +
          TRELLO_WINDOW_MARGIN_MS -
          now,
      );
    }
  }
}
