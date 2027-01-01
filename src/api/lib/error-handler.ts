import { ValidationError } from "elysia";
import { OrganizationLimitError } from "@/api/features/plans/organization-limit";
import { SeatLimitError } from "@/api/features/plans/seats";
import { reportError } from "@/api/lib/error-reporting";
import { errorText } from "@/api/lib/error-text";
import {
  AccountGoneError,
  isCrossOrganizationRefusal,
  isTransientDatabaseError,
  ProEditionError,
  RequestOrganizationError,
  ServiceUnavailableError,
  SessionEndedError,
} from "@/api/lib/errors";
import { translate } from "@/api/lib/i18n";
import { inviteClosedAnswer } from "@/api/lib/invite-closed";
import logger from "@/api/lib/logger";
import { PageSizeError } from "@/api/lib/offset-page";
import config from "@/config";
import { redactInviteTokens } from "@/shared/invites";
import {
  ORGANIZATION_ERROR_HEADER,
  ORGANIZATION_ERROR_ID_HEADER,
} from "@/shared/organization-slugs";

// NOTE: The whole `onError` body, extracted so it can be tested directly. Two of its branches (a
// generic throw, a deliberate `status(...)`) can only be reached through a route that raises them,
// and a probe route added to the shared `@/app` instance is unreliable: Elysia compiles its router
// on first use, so whether the probe is reachable depends on which test file called `handle()`
// first, which is exactly the order-dependent failure docs/testing.md warns about.

// NOTE: fazer-ai/projects#957 (docs/pagination.md). The refusal of a page size past the ceiling, read by
// `handleApiError` (REST) and by the MCP runner (`MCP_REFUSALS`), so both name the same ceiling.
export function pageSizeRefusal(
  error: unknown,
): { status: 422; error: string; extra: { max: number } } | null {
  return error instanceof PageSizeError
    ? {
        status: 422,
        error: translate(
          "errors.pageSizeTooLarge",
          "pageSize can be at most {{max}}",
          { max: error.max },
        ),
        extra: { max: error.max },
      }
    : null;
}

export function handleApiError({
  path,
  method,
  route,
  error,
  code,
}: {
  path: string;
  method?: string;
  // NOTE: the matched route's template, asked only when an error is reported (Codex r7 on #639):
  // the report never carries the concrete path. Left out, the report says `unmatched`.
  route?: () => string;
  error: unknown;
  // NOTE: Elysia's own union, plus the number a custom `status(...)` produces.
  code: string | number;
}): Response | undefined {
  // NOTE: Every error this handler produces for an /api path is `{ error: string }`, matching what
  // the OpenAPI spec documents (see src/api/lib/openapi.ts) and what the client's `api.ts` reads.
  // Non-API paths keep plain text: they are browser navigations that never reach a JSON consumer,
  // and a body-shape guarantee nothing tests would be a promise we don't keep.
  // Elysia's own 422 for a request that fails the route's schema included (fazer-ai/projects#321).
  const isApi = path === "/api" || path.startsWith("/api/");
  // NOTE: the path as the log writes it, an invite's token replaced (fazer-ai/projects#650).
  const logged = redactInviteTokens(path);
  const fail = (message: string, status: number) =>
    isApi
      ? Response.json({ error: message }, { status })
      : new Response(message, { status });

  // NOTE: Handle BigInt parsing errors as 400 Bad Request
  if (error instanceof SyntaxError && error.message.includes("BigInt")) {
    return fail("Invalid ID format", 400);
  }

  // NOTE: A transient database failure, wherever it surfaced: while verifying the session (the
  // pool reconnecting during a hot reload) or past it, in a domain service or the idempotency
  // ledger (a restart or a failover terminating the query in flight, fazer-ai/projects#38). 503
  // tells the client to retry instead of treating it as a logout or a bug; logged as a warning,
  // not an error, so a brief blip doesn't spam the error log. The reply never carries the
  // driver's message, which can name the host or the query.
  if (isTransientDatabaseError(error)) {
    logger.warn({ error }, "%s database unavailable", logged);
    return fail(
      error instanceof ServiceUnavailableError
        ? error.message
        : new ServiceUnavailableError().message,
      503,
    );
  }

  // NOTE: fazer-ai/projects#695 (docs/saas.md, section 3.2). A person was being added to an
  // organization whose plan has no seat left: 409 `seat_limit`, with the plan and its seats, so the
  // screen can say what the limit is.
  if (error instanceof SeatLimitError) {
    const message = translate(
      "errors.seatLimit",
      "The organization's plan has no seat left for another member. An owner can see the plan in Settings → Organization.",
    );
    return isApi
      ? Response.json(
          {
            error: message,
            code: "seat_limit",
            plan: error.plan,
            seats: error.seats,
          },
          { status: 409 },
        )
      : new Response(message, { status: 409 });
  }

  // NOTE: fazer-ai/projects#859 (docs/saas.md, section 3.8). The person already owns as many organizations
  // as they may. The refusal of a promotion says nothing of how many or which.
  if (error instanceof OrganizationLimitError) {
    const message = error.self
      ? translate(
          "errors.organizationLimit",
          "You've reached the limit on how many organizations you can own. If you need more, contact support.",
        )
      : translate(
          "errors.organizationLimitOther",
          "This person has already reached the limit on how many organizations they can own.",
        );
    return isApi
      ? Response.json(
          { error: message, code: "organization_limit" },
          { status: 422 },
        )
      : new Response(message, { status: 422 });
  }

  // NOTE: fazer-ai/projects#957 (docs/pagination.md). A page size past the ceiling.
  const sizeRefusal = pageSizeRefusal(error);
  if (sizeRefusal) {
    return isApi
      ? Response.json(
          {
            error: sizeRefusal.error,
            code: "page_size_too_large",
            max: sizeRefusal.extra.max,
          },
          { status: 422 },
        )
      : new Response(sizeRefusal.error, { status: 422 });
  }

  if (error instanceof AccountGoneError || error instanceof SessionEndedError)
    return fail(translate("errors.unauthorized", "Unauthorized"), 401);

  // NOTE: fazer-ai/projects#1685. The invite a sign-up came through closed while it ran: the answer its
  // acceptance gives (`inviteClosedAnswer`), and nothing was created.
  const invite = inviteClosedAnswer(error);
  if (invite) {
    const { status, ...body } = invite;
    return isApi
      ? Response.json(body, { status })
      : new Response(body.error, { status });
  }

  // NOTE: docs/editions.md, section 6. A Free stub reached a branch only the Pro has.
  if (error instanceof ProEditionError) {
    return fail(
      translate("errors.proEdition", "Available in the Pro edition"),
      403,
    );
  }

  // NOTE: fazer-ai/projects#649. A session request that names an organization the person is not in
  // (404), names two (400), or names none while the person is not in organization 1 (409, which
  // makes a tab from before the slug routes reload into them). The `code` says which.
  if (error instanceof RequestOrganizationError) {
    const message = {
      organization_mismatch: translate(
        "errors.organizationMismatch",
        "The request names two different organizations",
      ),
      organization_not_found: translate(
        "errors.organizationNotFound",
        "Organization not found",
      ),
      organization_required: translate(
        "errors.organizationRequired",
        "Open the app again to choose an organization",
      ),
      organization_moved: translate(
        "errors.organizationMoved",
        "This address now belongs to another organization. Open the app again.",
      ),
      page_outdated: translate(
        "errors.pageOutdated",
        "This page is from an older version of the app. Reload it to keep working.",
      ),
      organization_suspended: translate(
        "errors.organizationSuspended",
        "This organization is suspended. Contact support for help.",
      ),
    }[error.code];
    // NOTE: the code also rides a header, so the page learns it lost the organization from any
    // answer without reading the body its caller will read (Codex r9 on #771).
    // NOTE: fazer-ai/projects#887. A suspension also names the organization, since a page may ask in
    // another organization than its own (the consent screen's `org`), and acts only on its own.
    const headers: Record<string, string> = {
      [ORGANIZATION_ERROR_HEADER]: error.code,
      ...(error.orgId !== undefined
        ? { [ORGANIZATION_ERROR_ID_HEADER]: error.orgId.toString() }
        : {}),
    };
    return isApi
      ? Response.json(
          { error: message, code: error.code },
          { status: error.status, headers },
        )
      : new Response(message, { status: error.status, headers });
  }

  // NOTE: fazer-ai/projects#723. The database refused a reference into another organization: the
  // caller named something that, for them, does not exist. 422, never the database's text.
  if (isCrossOrganizationRefusal(error)) {
    logger.warn("%s refused a reference into another organization", logged);
    return fail(
      translate(
        "errors.crossOrganization",
        "Something this request names does not exist",
      ),
      422,
    );
  }

  // NOTE: A body that is not valid JSON never reaches a handler, so without this Elysia answers
  // its own plain-text `400 Bad Request` and the /api error shape breaks for the one case a
  // client is most likely to hit while integrating. Logged at warn: it is a caller mistake, not
  // a server fault, and it is trivially reachable by anyone with curl.
  if (code === "PARSE") {
    logger.warn("%s malformed request body", logged);
    return fail("Malformed request body", 400);
  }

  // NOTE: Codex r5 on #642. A request that fails its schema is logged by the field it names and
  // never by the error itself: Elysia's message carries `found`, the whole body as sent, which on
  // the sign-in routes is a password, a reset code or a reset token in plain text, and the log
  // ships to Loki. It is the caller's mistake, so a warning, like a malformed body.
  if (
    code === "VALIDATION" &&
    error instanceof ValidationError &&
    error.type !== "response"
  ) {
    // NOTE: fazer-ai/projects#1223, from fullstack-master#934. By the registered route: a rejected
    // value can sit in a path parameter, so a route that could not be resolved is logged as
    // `unmatched`, never as the path sent.
    logger.warn(
      "%s request failed validation: %s",
      route ? route() : logged,
      validationMessage(error),
    );
    return isApi ? fail(validationMessage(error), 422) : undefined;
  }

  // NOTE: a handler returning or throwing `status(...)` arrives here too, as an
  // ElysiaCustomStatusResponse, whose code is the number, and so does a thrown `Response`. That is a
  // deliberate answer, not a failure, so it is left for Elysia to serialize. An Error never is: Elysia
  // takes its `code` too, and a library may have put a number there.
  const deliberate =
    !(error instanceof Error) &&
    (typeof code === "number" || error instanceof Response);
  // NOTE: `%s` writes only the class and the message, and the calls are what says where it broke. Not for
  // an unknown address, which any crawler asks for.
  logger.error(
    "%s\n%s",
    logged,
    deliberate || code === "NOT_FOUND" ? error : errorText(error),
  );
  switch (code) {
    case "NOT_FOUND":
      // NOTE: SPA paths normally don't reach here because the /* catch-all
      // below serves index.html for any non-API, non-asset request.
      return fail("Not Found", 404);
    case "VALIDATION":
      // NOTE: fazer-ai/projects#321. A request that fails its schema was answered above with a 422
      // naming the field (Elysia's own report, `{ type: "validation", on, found }`, had no `error` for
      // the client and in production echoed the whole request back). What is left is a RESPONSE that
      // fails its schema: the server's fault, not the caller's, left to Elysia as before.
      return;
    default: {
      // NOTE: This must catch every remaining code, not just INTERNAL_SERVER_ERROR. A plain
      // `throw new Error(...)` from a handler or a service reports as UNKNOWN, and when it fell
      // through to Elysia's default the reply was a plain-text 500 carrying `error.message`
      // VERBATIM, in production too: the env check below lived in a branch a generic Error never
      // reached. Anything a dependency puts in a message (a connection string, a row, an upstream
      // payload) went straight to the caller.
      //
      // A thrown value that is no Error (`throw "text"`) is answered the same way, since Elysia would
      // send the value itself.
      if (deliberate) return;
      // NOTE: where a request's server error is reported (docs/error-reporting.md): an unexpected
      // throw, never a 4xx, a 503 or a deliberate status. A no-op without SENTRY_DSN.
      reportError(error, { route: route?.() ?? "unmatched", method });
      const message =
        config.env === "development"
          ? ((error as Error)?.stack ?? String(error))
          : "Something went wrong";
      return fail(`${message}`, 500);
    }
  }
}

// NOTE: The first failure TypeBox reports, by its JSON pointer: `/title` is the field `title`,
// `/items/0/name` is `items.0.name`. A failure on the whole body or query (an empty pointer, or a
// union with no single field to blame) is named as that.
function validationMessage(error: ValidationError): string {
  const failure = error.valueError;
  const field = failure?.path.replace(/^\//, "").replaceAll("/", ".") ?? "";
  if (field === "") {
    return error.type === "body"
      ? translate("errors.bodyInvalid", "The request body is invalid")
      : translate("errors.requestInvalid", "The request is invalid");
  }
  return failure?.value === undefined
    ? translate("errors.fieldRequired", 'The field "{{field}}" is required', {
        field,
      })
    : translate("errors.fieldInvalid", 'The field "{{field}}" is invalid', {
        field,
      });
}
