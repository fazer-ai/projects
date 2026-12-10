// NOTE: The one way from the Asana importer to the network (docs/portability.md 5.2 and 6.3). It sends
// GET only, refused in code before anything leaves the process, since the source is someone's live
// workspace; it keeps under the domain's requests per minute (150 on a free domain, 1,500 on a paid
// one) with at most 50 reads in flight, waits out a 429 by its `Retry-After`, and saves every page to
// the run's staging, so a retried parse reads the pages again instead of spending the rate limit twice.
// The personal access token rides as `Bearer`, sent only to the API's own origin; an attachment's
// `download_url` is a link Asana already signed, so it is fetched with no credential at all. The
// `fetch`, the clock and the resolver are injected, so tests drive it with a fake server and no wall
// clock. `tests/shared/portability/trello/network-fence.test.ts` fails on any other way out of this
// folder.

import { lookup } from "node:dns/promises";
import {
  isInternalAddress,
  readBounded,
  type SourceStaging,
} from "@/shared/portability/http";

export const ASANA_API = "https://app.asana.com/api/1.0";
export const ASANA_WINDOW_MS = 60_000;
export const ASANA_WINDOW_MAX = { free: 150, paid: 1500 } as const;
export const ASANA_IN_FLIGHT_MAX = 50;
// NOTE: The window is held a second longer than a minute: a request released exactly at the edge is
// one too many in some minute as Asana's clock measures them.
export const ASANA_WINDOW_MARGIN_MS = 1000;
export const ASANA_DOWNLOAD_MAX = 250 * 1024 * 1024;
const MAX_RETRIES = 5;
const MAX_REDIRECTS = 5;
// NOTE: Where a `download_url` may point, or redirect to: Asana's hosts and the storage behind them.
// Their DNS belongs to Asana and AWS; the address check still runs on every hop.
const DOWNLOAD_DOMAINS = ["asana.com", "asanausercontent.com", "amazonaws.com"];

const underAny = (host: string, domains: string[]) =>
  domains.some((d) => host === d || host.endsWith(`.${d}`));

export class AsanaMethodError extends Error {
  constructor(method: string) {
    super(`the Asana client sends GET only, not ${method}`);
    this.name = "AsanaMethodError";
  }
}

export class AsanaHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`Asana answered ${status} for ${path}`);
    this.name = "AsanaHttpError";
  }
}

export class AsanaAddressError extends Error {
  constructor(readonly url: string) {
    super(`refusing ${url}: it is not https, or its host is not Asana's`);
    this.name = "AsanaAddressError";
  }
}

export class AsanaSizeError extends Error {
  constructor(
    readonly path: string,
    readonly maxBytes: number,
  ) {
    super(`${path} is larger than ${maxBytes} bytes`);
    this.name = "AsanaSizeError";
  }
}

export interface AsanaClientOptions {
  token: string;
  // NOTE: The domain's plan decides its budget; a run that does not know it reads at the free one.
  plan?: keyof typeof ASANA_WINDOW_MAX;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  staging?: SourceStaging;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
  resolve?: (host: string) => Promise<string[]>;
}

export class AsanaClient {
  private readonly sent: number[] = [];
  private readonly fetcher: NonNullable<AsanaClientOptions["fetch"]>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly windowMax: number;
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];
  requests = 0;
  maxInFlight = 0;

  constructor(private readonly options: AsanaClientOptions) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.baseUrl = options.baseUrl ?? ASANA_API;
    this.windowMax = ASANA_WINDOW_MAX[options.plan ?? "free"];
    this.resolve =
      options.resolve ??
      (async (host) =>
        (await lookup(host, { all: true })).map((r) => r.address));
  }

  // NOTE: Every request goes through here, and the method check is its first line. `fresh` skips the
  // staging both ways, for an answer that must not be replayed (a signed link that expires).
  async request(
    method: string,
    path: string,
    query: Record<string, string> = {},
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<Uint8Array> {
    return (await this.requestWithSource(method, path, query, fresh)).bytes;
  }

  private async requestWithSource(
    method: string,
    path: string,
    query: Record<string, string>,
    fresh: boolean,
  ): Promise<{ bytes: Uint8Array; staged: boolean }> {
    if (method.toUpperCase() !== "GET") throw new AsanaMethodError(method);
    // NOTE: The path is joined under the base, never resolved against it: an absolute or
    // scheme-relative path would otherwise carry the token to another origin.
    const base = new URL(this.baseUrl);
    const url = new URL(
      `${base.pathname.replace(/\/$/, "")}/${path.replace(/^\/+/, "")}`,
      base,
    );
    if (url.origin !== base.origin)
      throw new Error(`refusing to send the Asana token to ${url.origin}`);
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    if (fresh)
      return {
        bytes: await this.limited(() => this.send(url, url.pathname, null)),
        staged: false,
      };
    return this.fetchStaged(url, url.pathname);
  }

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    return (await this.getWithSource<T>(path, query)).value;
  }

  // NOTE: The answer and whether it came from the staging, so a reader can tell a replayed page (whose
  // signed links may have expired) from one read just now.
  async getWithSource<T>(
    path: string,
    query: Record<string, string> = {},
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<{ value: T; staged: boolean }> {
    const { bytes, staged } = await this.requestWithSource(
      "GET",
      path,
      query,
      fresh,
    );
    return { value: JSON.parse(new TextDecoder().decode(bytes)) as T, staged };
  }

  // NOTE: An Asana-hosted attachment's file, from its signed `download_url`, with no credential.
  // `maxBytes` is the plan's per-file limit, enforced while the body is read. The staging key is the
  // attachment's gid, since the signed URL changes on every listing.
  async download(
    url: string,
    attachmentGid: string,
    { maxBytes = ASANA_DOWNLOAD_MAX }: { maxBytes?: number } = {},
  ): Promise<Uint8Array> {
    const target = new URL(url);
    if (
      target.protocol !== "https:" ||
      !underAny(target.hostname, DOWNLOAD_DOMAINS)
    )
      throw new AsanaAddressError(target.toString());
    const key = `attachment:${attachmentGid}`;
    const staged = await this.options.staging?.read(key);
    if (staged) {
      if (staged.length > maxBytes)
        throw new AsanaSizeError(`attachment ${attachmentGid}`, maxBytes);
      return staged;
    }
    const bytes = await this.limited(() =>
      this.send(target, `attachment ${attachmentGid}`, maxBytes),
    );
    await this.options.staging?.write(key, bytes);
    return bytes;
  }

  private async fetchStaged(
    url: URL,
    label: string,
  ): Promise<{ bytes: Uint8Array; staged: boolean }> {
    const stagingKey = `${url.pathname}?${[...url.searchParams]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      // NOTE: Encoded again, so `?x=a%26y%3Db` and `?x=a&y=b` never share a staged answer.
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&")}`;
    const staged = await this.options.staging?.read(stagingKey);
    if (staged) return { bytes: staged, staged: true };
    const bytes = await this.limited(() => this.send(url, label, null));
    await this.options.staging?.write(stagingKey, bytes);
    return { bytes, staged: false };
  }

  // NOTE: At most 50 reads in flight, Asana's concurrency limit for GETs; the rest wait their turn.
  private async limited<T>(run: () => Promise<T>): Promise<T> {
    while (this.inFlight >= ASANA_IN_FLIGHT_MAX)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      return await run();
    } finally {
      this.inFlight--;
      this.waiting.shift()?.();
    }
  }

  private async send(
    url: URL,
    label: string,
    download: number | null,
  ): Promise<Uint8Array> {
    let target = url;
    // NOTE: An API call is never followed through a redirect (the token would go with it); a download
    // may be, within Asana's storage, and each hop is checked like the first.
    for (let hop = 0; ; hop++) {
      if (download !== null) await this.checkAddress(target);
      const response = await this.attempt(target, label, download !== null);
      if (response.status < 300 || response.status >= 400)
        return download === null
          ? new Uint8Array(await response.arrayBuffer())
          : await readBounded(
              response,
              download,
              () => new AsanaSizeError(label, download),
            );
      const location = response.headers.get("Location");
      if (download === null || !location || hop >= MAX_REDIRECTS)
        throw new AsanaHttpError(response.status, label);
      target = new URL(location, target);
    }
  }

  private async checkAddress(target: URL) {
    if (
      target.protocol !== "https:" ||
      !underAny(target.hostname, DOWNLOAD_DOMAINS)
    )
      throw new AsanaAddressError(target.toString());
    const addresses = await this.resolve(target.hostname);
    if (!addresses.length || addresses.some(isInternalAddress))
      throw new AsanaAddressError(target.toString());
  }

  private async attempt(
    target: URL,
    label: string,
    download: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (!download && target.origin === new URL(this.baseUrl).origin)
      headers.Authorization = `Bearer ${this.options.token}`;
    for (let attempt = 0; ; attempt++) {
      await this.waitForWindow();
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
        throw new AsanaHttpError(response.status, label);
      return response;
    }
  }

  // NOTE: `Retry-After` in seconds or as an HTTP date (RFC 9110 10.2.3); otherwise a whole window.
  private retryDelay(headers: Headers): number {
    const retry = headers.get("Retry-After")?.trim() ?? "";
    if (/^\d+$/.test(retry)) return Number(retry) * 1000;
    const at = retry ? Date.parse(retry) : Number.NaN;
    if (Number.isFinite(at)) return Math.max(0, at - this.now());
    return ASANA_WINDOW_MS;
  }

  // NOTE: A sliding window of the last minute: the request past the budget waits until the oldest one
  // leaves it. The place is taken in the same synchronous step that finds it free, so two reads waking
  // together cannot both take the last one.
  private async waitForWindow() {
    while (true) {
      const now = this.now();
      while (
        this.sent.length &&
        (this.sent[0] ?? 0) <= now - ASANA_WINDOW_MS - ASANA_WINDOW_MARGIN_MS
      )
        this.sent.shift();
      if (this.sent.length < this.windowMax) {
        this.sent.push(now);
        return;
      }
      await this.sleep(
        (this.sent[0] ?? now) + ASANA_WINDOW_MS + ASANA_WINDOW_MARGIN_MS - now,
      );
    }
  }
}
