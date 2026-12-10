// A failed request. `serverMessage` is the `{ error }` the API wrote for a person, or null when the
// answer carried none (a proxy's HTML page, an empty body) or there
// was no answer at all. `message` is for logs and devtools only: what a screen shows goes through
// `errorMessage` (src/client/lib/utils.ts), which decides whether the server's words are fit to show.
//
// `unreadable` marks an answer that arrived but is not what the API writes: a 2xx whose body is not
// JSON, is empty, or is a bare string (#124). It is a server fault, not a connection one, and
// `errorMessage` says so; `status` is then the status it came with, when known.
//
// NOTE: its own module, with no imports, so utils.ts can recognise it without pulling in the Eden
// client (and with it the i18n instance) that tasks.ts builds on.
export class ApiError extends Error {
  readonly unreadable: boolean;
  // NOTE: the rule a 422 names, when the route sends one (a reminder's `code`, fazer-ai/projects#738).
  readonly code: string | null;

  constructor(
    readonly status: number,
    readonly serverMessage: string | null = null,
    options?: ErrorOptions & { unreadable?: boolean; code?: string },
  ) {
    super(
      serverMessage ??
        (options?.unreadable ? `unreadable HTTP ${status}` : `HTTP ${status}`),
      options,
    );
    this.name = "ApiError";
    this.unreadable = options?.unreadable ?? false;
    this.code = options?.code ?? null;
  }
}
