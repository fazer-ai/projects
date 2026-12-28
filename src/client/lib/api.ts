import { treaty } from "@elysiajs/eden";
import type { App } from "@/app";
import { markAnswered } from "@/client/lib/answeredAt";
import { ApiError } from "@/client/lib/apiError";
import { reporting } from "@/client/lib/connectivity";
import i18n from "@/client/lib/i18n";
import {
  LIVE_ORIGIN_HEADER,
  liveFetch,
  nextLiveOrigin,
} from "@/client/lib/liveOrigin";
import { droppingOnSignOut, offlineCaching } from "@/client/lib/offlineCache";
import {
  ORGANIZATION_HEADER,
  ORGANIZATION_ID_HEADER,
  organizationHeaders,
  pageOrganizationPin,
  pageOrganizationSlug,
} from "@/client/lib/pageOrganization";
import { recordingFetch } from "@/client/lib/recentActivity";
import { serverErrorString } from "@/client/lib/utils";
import {
  ORGANIZATION_ERROR_HEADER,
  ORGANIZATION_ERROR_ID_HEADER,
} from "@/shared/organization-slugs";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";

// NOTE: `parseDate: false` disables Eden treaty's default JSON reviver that
// auto-converts any string matching an ISO 8601 / RFC 1123 / dd-mm-yyyy regex
// into a `Date`. The conversion is invisible to the type system (Eden infers
// the wire-format shape, where `Date` already flattens to `string`), so call
// sites like `typeof v.expiresAt === "string"` silently start rejecting valid
// responses, and React effects with date fields in deps fire on every fetch
// because each parse yields a new `Date` instance. Keep this `false` and
// always treat date fields on the client as ISO strings. See `docs/eden-treaty.md`.
// NOTE: what every answer from the app announces to the whole page, whichever client asked.
function announceResponse(response: Response) {
  if (response.status === 401) {
    window.dispatchEvent(new CustomEvent("auth:unauthorized"));
  } else if (
    response.status === 404 &&
    response.headers.get(ORGANIZATION_ERROR_HEADER) === "organization_not_found"
  ) {
    // NOTE: fazer-ai/projects#649. The server no longer has this person in the page's organization:
    // the same loss the socket announces, for a tab whose socket is down (Codex r9 on #771).
    window.dispatchEvent(new CustomEvent("organization:lost"));
  } else if (
    response.status === 409 &&
    response.headers.get(ORGANIZATION_ERROR_HEADER) === "organization_moved"
  ) {
    // NOTE: fazer-ai/projects#851. The page's slug names another organization by now.
    window.dispatchEvent(new CustomEvent("organization:moved"));
  } else if (
    response.status === 403 &&
    response.headers.get(ORGANIZATION_ERROR_HEADER) === "organization_suspended"
  ) {
    // NOTE: fazer-ai/projects#887. The instance operator suspended the organization the answer names,
    // which the page acts on only when it is its own (Codex r1 on #895).
    // NOTE: Codex r29 on #895. An answer that does not name it (a proxy dropped the id header) may be
    // about another organization than the page's: the session is read again, which drops nothing by
    // itself, instead of acting on the page's organization.
    const organizationId = response.headers.get(ORGANIZATION_ERROR_ID_HEADER);
    window.dispatchEvent(
      organizationId
        ? new CustomEvent("organization:suspended", {
            detail: { organizationId },
          })
        : new CustomEvent("organization:suspension-unnamed"),
    );
  } else if (response.status === 429) {
    // NOTE: rate limiting is a whole-app condition, not one screen's error: it
    // hits whatever request happens to be in flight, including background ones
    // with nowhere to render a message. <GlobalApiToasts> turns this into a
    // single coalesced toast so the user learns why the app went quiet.
    // NOTE: the headers say when the limiter's window resets, which is how long `TasksLiveProvider`
    // holds its rereads (fazer-ai/projects#288).
    window.dispatchEvent(
      new CustomEvent("api:rate-limited", {
        detail: { headers: response.headers },
      }),
    );
  }
}

// NOTE: fazer-ai/projects#649. The organization of the page goes with every request; a page with no
// slug sends none, which the server reads as organization 1 (docs/organizations.md, section 2.4).
const requestHeaders = (): Record<string, string> => {
  const slug = pageOrganizationSlug();
  const pin = pageOrganizationPin();
  return {
    "Accept-Language": i18n.language,
    [LIVE_ORIGIN_HEADER]: nextLiveOrigin(),
    ...(slug ? { [ORGANIZATION_HEADER]: slug } : {}),
    ...(pin ? { [ORGANIZATION_ID_HEADER]: pin } : {}),
    ...(document.visibilityState === "hidden"
      ? { [PAGE_HIDDEN_HEADER]: "1" }
      : {}),
  };
};

// NOTE: the live-origin fetch, reporting whether each request reached the server, which is what
// the offline banner and the connection screen go by (src/client/lib/connectivity.ts).
// NOTE: and keeping the answers the offline screens read, served back when nothing answers
// (src/client/lib/offlineCache.ts, fazer-ai/projects#433).
// NOTE: fazer-ai/projects#1002 (Codex r2 on #1006). Each answer marked when its headers arrive, on the
// Response the treaty returns (`onResponse` gets a clone of it).
// NOTE: fazer-ai/projects#654. And keeping the last failed ones for the bug report panel
// (recentActivity.ts), which offers them and never sends them unasked.
const reportedFetch = reporting(liveFetch);
const cachedFetch = offlineCaching(recordingFetch(reportedFetch));
const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const response = await cachedFetch(input, init);
  markAnswered(response);
  return response;
}) as typeof fetch;

export const api = treaty<App>(window.location.origin, {
  headers: requestHeaders,
  onResponse: announceResponse,
  fetcher,
  parseDate: false,
});

// NOTE: fazer-ai/projects#434. A queued write replayed as it was made: the same headers and fetcher
// as every request, and the answer whatever its status (the queue reads a 409's `current`). A
// request nobody answered rejects.
// NOTE: fazer-ai/projects#781. With `organization`, a write made in another one than the page's: it goes
// with that one's slug and pinned to its id, past the page's cache and its record of what failed, and
// what the server says of that organization is the caller's, never announced as the page's.
export async function appRequest(
  path: string,
  init: RequestInit,
  organization?: { id: string; slug: string },
): Promise<Response> {
  if (organization) {
    const response = await droppingOnSignOut(() =>
      reportedFetch(`${window.location.origin}${path}`, {
        ...init,
        headers: {
          ...requestHeaders(),
          ...organizationHeaders(organization.slug, organization.id),
          ...(init.headers as Record<string, string>),
        },
      }),
    );
    if (response.status === 401 || response.status === 429)
      announceResponse(response);
    return response;
  }
  const response = await fetcher(`${window.location.origin}${path}`, {
    ...init,
    headers: {
      ...requestHeaders(),
      ...(init.headers as Record<string, string>),
    },
  });
  announceResponse(response);
  return response;
}

// NOTE: a request to the app that cannot go through the Eden client, because its body must arrive
// exactly as sent (the attachment text route, #294: Eden turns a body that reads like a number, a
// boolean or a date into one). It goes the same way as every Eden request: the same headers, the
// same fetcher (connectivity and live origin), the same 401 and 429 events (Codex r3 on #299), and a
// request nobody answered as `ApiError(0)`, like `unwrap`. A refusal is an `ApiError` with the
// server's `{ error }`; reading the body of a success is the caller's.
export async function appFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(`${window.location.origin}${path}`, {
      ...init,
      headers: {
        ...requestHeaders(),
        ...(init.headers as Record<string, string>),
      },
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, null, { cause: error });
  }
  announceResponse(response);
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    throw new ApiError(response.status, serverErrorString(body));
  }
  return response;
}
