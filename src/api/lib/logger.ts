import path, { join } from "node:path";
import pino, { type DestinationStream } from "pino";
import type { PrettyOptions } from "pino-pretty";
import config from "@/config";
import { redactInviteTokens } from "@/shared/invites";

// NOTE: No credential from the configuration may reach a log (Codex r5 on #234: the startup log
// printed the attachments bucket's key pair, which an exact list of names did not cover). So a key is
// masked by what its NAME says, at any depth: anything holding secret, password, token, credential
// or key (`accessKeyId`, `secretAccessKey`, `apiKey`, `encryptionKey`, `jwtSecret`,
// `webhookSecret`...), plus the connection string. Masking too much costs a line of startup log;
// masking too little leaks a credential, so the rule errs wide. `omitKeys` adds exact names on top.
const SECRET_KEY_NAME =
  /secret|passw|token|credential|key|cookie|databaseurl|connectionstring|dsn/i;

// NOTE: And by what a VALUE says: a URL that carries a password keeps everything but the password.
const URL_WITH_PASSWORD = /^([a-z][a-z0-9+.-]*:\/\/[^:/?#@\s]*):[^@/?#\s]*@/i;

const MASK = "********";

export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_NAME.test(key);
}

// NOTE: A number or a flag under such a name (`apiKeyPerMin`, `setupTokenRequired`) is a setting,
// not a credential, and stays readable.
function omitKeys(obj: Record<string, unknown>, keys: string[]) {
  for (const key in obj) {
    const value = obj[key];
    if (keys.includes(key)) {
      obj[key] = MASK;
    } else if (
      isSecretKeyName(key) &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      obj[key] = MASK;
    }
  }
}

function sanitizeItem(
  item: unknown,
  options?: DeepSanitizeObjectOptions,
): unknown {
  if (typeof item === "string") {
    const shown = item.replace(URL_WITH_PASSWORD, `$1:${MASK}@`);
    return `${shown.slice(0, 50)}${shown.length > 50 ? "…" : ""}`;
  }
  if (Array.isArray(item)) {
    return item.map((i) => sanitizeItem(i, options));
  }
  if (typeof item === "object") {
    return deepSanitizeObject(item as Record<string, unknown>, options);
  }
  return item;
}

interface DeepSanitizeObjectOptions {
  omitKeys?: string[];
}

export function deepSanitizeObject(
  obj: Record<string, unknown>,
  options?: DeepSanitizeObjectOptions,
) {
  const output = structuredClone(obj);
  omitKeys(output, options?.omitKeys ?? []);

  for (const key in output) {
    output[key] = sanitizeItem(output[key], options);
  }

  return output;
}

// NOTE: The config keys masked in the boot log by exact name, on top of the masking by what a name
// says that `deepSanitizeObject` always applies (fazer-ai/projects#239: `googleClientSecret` went out
// in clear text; Codex r5 on #234: the bucket's key pair). tests/api/lib/loggable-config.test.ts and
// logger.config.test.ts fail on any key that looks like a secret and is not masked.
export const CONFIG_SECRET_KEYS = [
  "apiKey",
  "secret",
  "jwtSecret",
  "encryptionKey",
  "databaseUrl",
  "token",
  "webhookSecret",
  "googleClientSecret",
  "dsn",
  // NOTE: updateCheck.url (fazer-ai/projects#739). A private source may carry its credential in the
  // URL itself.
  "url",
];

export function loggableConfig(value: Record<string, unknown>): string {
  // NOTE: a bigint (the storage ceiling of fazer-ai/projects#694) is printed as its digits: plain
  // JSON.stringify throws on one, and the boot log would take the server down with it.
  return JSON.stringify(
    deepSanitizeObject(value, { omitKeys: CONFIG_SECRET_KEYS }),
    (_key, field) => (typeof field === "bigint" ? field.toString() : field),
    2,
  );
}

// NOTE: pino reads an error only under `err`, and one logged as `{ error }` would come out as `{}`.
const serializers = { error: pino.stdSerializers.err };

const SOURCE_ROOT = `${join(__dirname, "..", "..")}/`;
// NOTE: a frame of the runtime itself names no file ("native:7:39", "node:internal/timers:…").
const ABSOLUTE_PATH = /(?:^|[\s(])(?:\/|[A-Za-z]:\\)/;

// NOTE: fullstack#1139. The line of the caller, on every development record. A timer or a promise
// that runs the logger itself has no frame of ours (a package's, at most), and neither does a callback that
// ends in `return logger.error(…)`, which Bun leaves out of the stack: the record then goes without the line.
// The pino-caller package read a frame that was not there and threw inside the logger.
function callerLine(): { caller?: string } {
  const frame = String(new Error().stack ?? "")
    .split("\n")
    .map((line) => line.match(/^\s+at (.+)$/)?.[1])
    .find(
      (at) =>
        at !== undefined &&
        ABSOLUTE_PATH.test(at) &&
        !/node_modules[\\/]pino/.test(at) &&
        !at.includes(__filename),
    );
  return frame && !frame.includes("node_modules")
    ? { caller: frame.replace(SOURCE_ROOT, "") }
    : {};
}

// NOTE: In production, avoid pino transports (which use thread-stream worker threads)
// because the compiled binary's virtual FS prevents resolving packages like real-require.
// Write JSON to stdout instead — Docker captures stdout natively. `destination` exists for
// tests/api/lib/logger.test.ts, which builds the logger over an in-memory stream to read what it
// writes; the app passes none.
export function createLogger(
  env: string = config.env,
  destination?: DestinationStream,
) {
  if (env === "production") {
    const options = { serializers, level: config.logLevel };
    return destination ? pino(options, destination) : pino(options);
  }
  const options = {
    serializers,
    level: "debug",
    mixin: callerLine,
  };
  if (destination) return pino(options, destination);
  return pino({
    ...options,
    transport: {
      targets: [
        {
          level: config.logLevel,
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "SYS:standard",
            mkdir: true,
          } as PrettyOptions,
        },
        {
          level: config.logLevel,
          target: "pino-roll",
          options: {
            file: path.join("logs", "log"),
            size: "50m",
            limit: { count: 10 },
            mkdir: true,
          },
        },
      ],
    },
  });
}

const logger = createLogger();

export default logger;

// NOTE: The status to log for a finished request. A `Response` returned straight from a hook (the
// rate limiter answers from its own `beforeHandle`) carries its own status and does NOT update
// `set.status`, so reading `set.status` alone logs a 429 as a 200 and the log goes blind to the
// exact event you would be grepping for. Measured on Elysia 1.4.29 + elysia-rate-limit 4.6. Values
// returned from a route handler keep the two in sync, and src/app.ts's `onError` copies the status
// of the `Response` it answers with into `set.status` (#145), so this only changes the hook-Response
// case. Exported so `tests/api/lib/logger.test.ts` can pin it: the regression it guards against is
// invisible from the response the client sees.
export function loggedStatus(
  response: unknown,
  setStatus: number | string | undefined,
): number | string | undefined {
  return response instanceof Response ? response.status : setStatus;
}

// NOTE: fazer-ai/projects#1217 (template #526). The access line names a URL's query parameters but
// never their values. A Web Push endpoint is a capability URL (#705), the account lookup's `q` names a
// person (#944), an OAuth callback carries `code` and `state`, and a query that fails a route's schema
// would otherwise land in the log as sent: a list of names to hide always missed the next one. Each
// name appears once, with `…` for the value. The path stays as it is, unless `route` is given
// (fazer-ai/projects#1223, from fullstack-master#934): then it is the path as registered to the
// router (`/api/admin/organizations/:id/suspension`), since a request that failed the schema can
// carry the rejected value in a path parameter.
export function loggedUrl(raw: string, route?: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return route || (raw.split("?")[0] ?? raw);
  }
  const path = route || url.pathname;
  const keys = [...new Set(url.searchParams.keys())];
  return keys.length
    ? `${url.origin}${path}?${keys.map((k) => `${encodeURIComponent(k)}=…`).join("&")}`
    : `${url.origin}${path}`;
}

// NOTE: The access line, registered with `onAfterResponse` in src/app.ts. Exported so a test can put
// it in front of its own limiter instance (tests/api/lib/access-log.test.ts), since the app's
// budgets are pinned out of reach in tests.
export function logAccess({
  request,
  set,
  response,
  route,
}: {
  request: Request;
  set: { status?: number | string; headers?: Record<string, unknown> };
  response?: unknown;
  // NOTE: fazer-ai/projects#1223. The path as registered to the router, when one matched.
  route?: string;
}): void {
  // NOTE: fazer-ai/projects#654. The id the response carries (src/api/middlewares/request-id.ts).
  const requestId = set.headers?.["x-request-id"];
  const status = loggedStatus(response, set.status);
  // NOTE: fazer-ai/projects#1223, from fullstack-master#934. A 422 is logged by the route as
  // registered: the value it rejected may sit in the path.
  logger.info(
    { requestId: typeof requestId === "string" ? requestId : undefined },
    "%s %s [%s]",
    request.method,
    redactInviteTokens(
      loggedUrl(request.url, status === 422 ? route : undefined),
    ),
    status,
  );
}
