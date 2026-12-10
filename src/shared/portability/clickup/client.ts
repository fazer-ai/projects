// NOTE: The one way from the ClickUp importer to the network (docs/portability.md 5.2 and 6.2). It
// sends GET only, refused in code before anything leaves the process, since the source is someone's
// live workspace; it stays under the token's 100 requests per minute, waits out a 429 by its
// `Retry-After` (or ClickUp's own `X-RateLimit-Reset`), and saves every page to the run's staging, so
// a retried parse reads the pages again instead of spending the rate limit twice. The personal token
// rides in the `Authorization` header, sent only to the API's own origin and, for a download, only
// to ClickUp's hosts. The `fetch`, the clock and the resolver are injected, so tests drive it with a
// fake server and no wall clock. `tests/shared/portability/trello/network-fence.test.ts` fails on any
// other way out of this folder.

import { lookup } from "node:dns/promises";
import {
  isInternalAddress,
  readBounded,
  type SourceStaging,
} from "@/shared/portability/http";

export const CLICKUP_API = "https://api.clickup.com/api";
export const CLICKUP_WINDOW_MS = 60_000;
export const CLICKUP_WINDOW_MAX = 100;
// NOTE: The window is held a second longer than a minute: a request released exactly at the edge is
// the 101st in some minute as ClickUp's clock measures them.
export const CLICKUP_WINDOW_MARGIN_MS = 1000;
export const CLICKUP_DOWNLOAD_MAX = 250 * 1024 * 1024;
const MAX_RETRIES = 5;
const MAX_REDIRECTS = 5;
// NOTE: Hosts that may see the token on a download: ClickUp's own and its attachment storage.
const CREDENTIAL_DOMAINS = ["clickup.com", "clickup-attachments.com"];
// NOTE: Where a download may be redirected: those, plus the storage behind them. Their DNS belongs to
// ClickUp and AWS, so no one importing a workspace can point one at an internal address between the
// check and the connection; the address check still runs on every hop.
const DOWNLOAD_DOMAINS = [...CREDENTIAL_DOMAINS, "amazonaws.com"];

const underAny = (host: string, domains: string[]) =>
  domains.some((d) => host === d || host.endsWith(`.${d}`));

export class ClickUpMethodError extends Error {
  constructor(method: string) {
    super(`the ClickUp client sends GET only, not ${method}`);
    this.name = "ClickUpMethodError";
  }
}

export class ClickUpHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`ClickUp answered ${status} for ${path}`);
    this.name = "ClickUpHttpError";
  }
}

export class ClickUpAddressError extends Error {
  constructor(readonly url: string) {
    super(`refusing ${url}: it is not https, or its host is not ClickUp's`);
    this.name = "ClickUpAddressError";
  }
}

export class ClickUpSizeError extends Error {
  constructor(
    readonly path: string,
    readonly maxBytes: number,
  ) {
    super(`${path} is larger than ${maxBytes} bytes`);
    this.name = "ClickUpSizeError";
  }
}

export interface ClickUpClientOptions {
  token: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  staging?: SourceStaging;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
  resolve?: (host: string) => Promise<string[]>;
}

export class ClickUpClient {
  private readonly sent: number[] = [];
  private readonly fetcher: NonNullable<ClickUpClientOptions["fetch"]>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly resolve: (host: string) => Promise<string[]>;
  private queue: Promise<unknown> = Promise.resolve();
  requests = 0;

  constructor(private readonly options: ClickUpClientOptions) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.baseUrl = options.baseUrl ?? CLICKUP_API;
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
    if (method.toUpperCase() !== "GET") throw new ClickUpMethodError(method);
    // NOTE: The path is joined under the base, never resolved against it: an absolute or
    // scheme-relative path would otherwise carry the token to another origin.
    const base = new URL(this.baseUrl);
    const url = new URL(
      `${base.pathname.replace(/\/$/, "")}/${path.replace(/^\/+/, "")}`,
      base,
    );
    if (url.origin !== base.origin)
      throw new Error(`refusing to send the ClickUp token to ${url.origin}`);
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    return this.fetchStaged(url, url.pathname, null);
  }

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    return JSON.parse(
      new TextDecoder().decode(await this.request("GET", path, query)),
    ) as T;
  }

  // NOTE: An attachment's file, with the token, from ClickUp's hosts only. `maxBytes` is the plan's
  // per-file limit, enforced while the body is read.
  async download(
    url: string,
    { maxBytes = CLICKUP_DOWNLOAD_MAX }: { maxBytes?: number } = {},
  ): Promise<Uint8Array> {
    const target = new URL(url);
    if (
      target.protocol !== "https:" ||
      !underAny(target.hostname, CREDENTIAL_DOMAINS)
    )
      throw new ClickUpAddressError(target.toString());
    return this.fetchStaged(target, target.pathname, maxBytes);
  }

  private async fetchStaged(
    url: URL,
    label: string,
    download: number | null,
  ): Promise<Uint8Array> {
    const stagingKey = `${download === null ? "" : `${url.host}`}${url.pathname}?${[
      ...url.searchParams,
    ]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      // NOTE: Encoded again, so `?x=a%26y%3Db` and `?x=a&y=b` never share a staged answer.
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&")}`;
    const staged = await this.options.staging?.read(stagingKey);
    if (staged) {
      if (download !== null && staged.length > download)
        throw new ClickUpSizeError(label, download);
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
    let target = url;
    // NOTE: An API call is never followed through a redirect (the token would go with it); a download
    // may be, to ClickUp's storage, and each hop is checked like the first.
    for (let hop = 0; ; hop++) {
      if (download !== null) await this.checkAddress(target);
      const response = await this.attempt(target, label, download !== null);
      if (response.status < 300 || response.status >= 400)
        return download === null
          ? new Uint8Array(await response.arrayBuffer())
          : await readBounded(
              response,
              download,
              () => new ClickUpSizeError(label, download),
            );
      const location = response.headers.get("Location");
      if (download === null || !location || hop >= MAX_REDIRECTS)
        throw new ClickUpHttpError(response.status, label);
      target = new URL(location, target);
    }
  }

  private async checkAddress(target: URL) {
    if (
      target.protocol !== "https:" ||
      !underAny(target.hostname, DOWNLOAD_DOMAINS)
    )
      throw new ClickUpAddressError(target.toString());
    const addresses = await this.resolve(target.hostname);
    if (!addresses.length || addresses.some(isInternalAddress))
      throw new ClickUpAddressError(target.toString());
  }

  private async attempt(
    target: URL,
    label: string,
    download: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const credentialed = download
      ? underAny(target.hostname, CREDENTIAL_DOMAINS)
      : target.origin === new URL(this.baseUrl).origin;
    if (credentialed) headers.Authorization = this.options.token;
    for (let attempt = 0; ; attempt++) {
      await this.waitForWindow();
      this.sent.push(this.now());
      this.requests++;
      const response = await this.fetcher(target.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
      });
      if (response.status === 429 && attempt < MAX_RETRIES) {
        await response.body?.cancel().catch(() => undefined);
        await this.sleep(this.retryDelay(response.headers));
        continue;
      }
      if (!response.ok && (response.status < 300 || response.status >= 400))
        throw new ClickUpHttpError(response.status, label);
      return response;
    }
  }

  // NOTE: `Retry-After` in seconds or as an HTTP date (RFC 9110 10.2.3); otherwise ClickUp's
  // `X-RateLimit-Reset`, the Unix second the window reopens; otherwise a whole window.
  private retryDelay(headers: Headers): number {
    const retry = headers.get("Retry-After")?.trim() ?? "";
    if (/^\d+$/.test(retry)) return Number(retry) * 1000;
    const at = retry ? Date.parse(retry) : Number.NaN;
    if (Number.isFinite(at)) return Math.max(0, at - this.now());
    const reset = headers.get("X-RateLimit-Reset")?.trim() ?? "";
    if (/^\d+$/.test(reset))
      return Math.max(0, Number(reset) * 1000 - this.now());
    return CLICKUP_WINDOW_MS;
  }

  // NOTE: A sliding window of the last minute: the 101st request waits until the oldest one leaves it.
  private async waitForWindow() {
    while (true) {
      const now = this.now();
      while (
        this.sent.length &&
        (this.sent[0] ?? 0) <=
          now - CLICKUP_WINDOW_MS - CLICKUP_WINDOW_MARGIN_MS
      )
        this.sent.shift();
      if (this.sent.length < CLICKUP_WINDOW_MAX) return;
      await this.sleep(
        (this.sent[0] ?? now) +
          CLICKUP_WINDOW_MS +
          CLICKUP_WINDOW_MARGIN_MS -
          now,
      );
    }
  }
}
