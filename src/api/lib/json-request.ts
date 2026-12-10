import { translate } from "@/api/lib/i18n";

// NOTE: Codex r3 on #642. The password routes, and since fazer-ai/projects#633 the two-step
// verification and passkey ones, take JSON only. A page on another site can make the browser POST a
// form (urlencoded, multipart or text/plain) here with no preflight, and a login that answered it
// would sign the visitor into an account the other site chose (login CSRF) with a cookie
// `SameSite=Lax` lets through on that top-level navigation. A JSON body from another origin needs a
// preflight, which CORS refuses, so requiring the content type closes it whatever CORS_ORIGIN says.
export function jsonRequestOnly({
  request,
  set,
}: {
  request: Request;
  set: { status?: number | string };
}) {
  const type = (request.headers.get("content-type") ?? "").trim();
  if (!/^application\/json(\s*;|$)/i.test(type)) {
    set.status = 415;
    return {
      error: translate(
        "errors.jsonRequired",
        "This request must be sent as JSON.",
      ),
    };
  }
}
