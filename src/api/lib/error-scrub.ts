// NOTE: The one filter every error event passes through before it leaves the process, on the
// server (src/api/lib/error-reporting.ts) and in the browser (src/client/lib/errorReporting.ts).
// On the request and the user it is an allowlist on purpose: a field the SDK starts sending there in a future version is dropped
// here until someone decides it is safe, instead of leaking until someone notices.
//
// What survives: the exception and its stack, release, environment, tags and contexts, the
// request method and the URL without its query string or fragment (stack frame URLs too), and the
// user id. What goes:
// request headers (cookies and Authorization among them), cookies, body, query string, the user's
// email, name and IP address, `extra`, and every breadcrumb (a breadcrumb records a console line or
// a request URL, either of which can carry an email or a token).
//
// Kept free of server-only imports: the browser bundle imports it too.

import { redactInviteTokens } from "@/shared/invites";

interface ScrubbableFrame {
  filename?: unknown;
  abs_path?: unknown;
}

interface ScrubbableEvent {
  exception?: {
    values?: { stacktrace?: { frames?: ScrubbableFrame[] } }[];
  };
  request?: { method?: unknown; url?: unknown } & Record<string, unknown>;
  user?: { id?: unknown } & Record<string, unknown>;
  breadcrumbs?: unknown;
  extra?: unknown;
}

// NOTE: an invite's page keeps its token in the path, so it goes too (fazer-ai/projects#650).
export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return redactInviteTokens(cut === -1 ? url : url.slice(0, cut));
}

export function scrubErrorEvent<E extends object>(event: E): E {
  const target = event as ScrubbableEvent;
  if (target.request) {
    const { method, url } = target.request;
    target.request = {
      ...(typeof method === "string" ? { method } : {}),
      ...(typeof url === "string" ? { url: stripQuery(url) } : {}),
    };
  }
  // NOTE: a stackless browser error gets the page URL as its one frame's filename, query included.
  for (const value of target.exception?.values ?? []) {
    for (const frame of value.stacktrace?.frames ?? []) {
      if (typeof frame.filename === "string")
        frame.filename = stripQuery(frame.filename);
      if (typeof frame.abs_path === "string")
        frame.abs_path = stripQuery(frame.abs_path);
    }
  }
  const id = target.user?.id;
  if (typeof id === "string" || typeof id === "number") {
    // NOTE: an explicit null ip_address tells Sentry-compatible services not to fill it in from the
    // connection the event arrived on.
    target.user = { id: String(id), ip_address: null };
  } else {
    target.user = { ip_address: null };
  }
  delete target.breadcrumbs;
  // NOTE: the SDK copies a non-Error rejection's own properties here (`extra.__serialized__`), so a
  // rejected `{ email, password }` would travel whole. Nothing the template sends lives in `extra`.
  delete target.extra;
  return event;
}

// NOTE: the SDK's own collection switches, all off, passed to `init` on both sides. The scrub above
// is the guarantee; this keeps the SDK from gathering the data in the first place.
export const ERROR_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};
