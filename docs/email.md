# Email

## In short

transactional mail (`src/api/lib/mail/`): `MAIL_PROVIDER` `resend` (HTTP API with an `Idempotency-Key`, retried by the error NAME, never by status), `smtp` (`nodemailer`, never retried, since a timeout after `DATA` may have delivered), `console` in development and `none` in production when nothing is configured, `memory` in every test suite (`mailOutbox`); **every misconfiguration fails at boot by the variable's name** (`parseMailConfig`, and both credentials without `MAIL_PROVIDER` is refused, not resolved by precedence), `console` is refused in production and `memory` outside tests; `renderEmail` builds the HTML and the text part from the same blocks, escapes everything and refuses a button URL that is not absolute http(s), with a palette copied from `public/index.css` and held to it by a test; Mailpit under `docker compose --profile mail`. Also the signup and reset codes (6 digits, 15 minutes, 5 tries charged to every live code, 10 a day, one a minute, keyed HMAC at rest, the same answer whatever happened). Read before sending any message, touching the mail settings or the code flows.

Transactional mail lives in `src/api/lib/mail/`, ported from bunfire (fazer-ai/projects#631, part of #624). Two flows send it: the password signup and the password reset, both by a 6-digit code (fazer-ai/projects#632, below). The signup mails its code only with `ACCOUNT_VERIFICATION=email` (fazer-ai/projects#1032), which refuses the boot with no mail provider. With `admin` the account is created pending from the email and the password, nothing is mailed, and an administrator verifies it; an install with no mail sets `admin` on purpose. Mail is never needed to sign in or for the first administrator.

## Transports

| `MAIL_PROVIDER` | When | Notes |
| --- | --- | --- |
| `resend` | `RESEND_API_KEY` set | Resend's HTTP API via `fetch`, no SDK. The first-class path: every message carries an `Idempotency-Key`, so retries are safe. |
| `smtp` | `SMTP_HOST` set | `nodemailer`. The convenience path: Mailpit in dev, a relay, a provider that only speaks SMTP. |
| `console` | development, nothing configured | Logs the text part. Refused in production, since the messages coming next carry reset and verification codes. |
| `none` | production, nothing configured | Mail is off: `isMailEnabled()` is false and `sendMail` rejects with a `MailDeliveryError` saying so. A flow that needs mail checks `isMailEnabled()` first and tells the person it is not available. |
| `memory` | tests, nothing configured | `NODE_ENV=test` with no credentials, which `tests/setup.ts` guarantees by blanking every mail variable. Messages land in `mailOutbox`. Refused outside `NODE_ENV=test`. |

`MAIL_PROVIDER` is optional; empty means "decide from the credentials". **Both credentials set without `MAIL_PROVIDER` is refused at boot** instead of resolved by precedence: a leftover `SMTP_HOST` silently losing to a new `RESEND_API_KEY` (or the reverse) is drift nobody notices until mail stops arriving. Every other misconfiguration also fails at boot by the variable's name: a missing `MAIL_FROM` for a real provider, a malformed `MAIL_FROM`, `MAIL_PROVIDER=resend` without a key, `MAIL_PROVIDER=smtp` without a host, an unknown provider, an `SMTP_SECURE` that is not `true`/`false`. The rules are one pure function, `parseMailConfig` (`src/api/lib/mail/mail.settings.ts`), pinned case by case in `tests/api/lib/mail/mail-settings.test.ts`; `tests/api/mail-config.test.ts` boots `src/config.ts` in its own process to prove it is what reads the environment.

`config.mail` is mutable on purpose, like `config.jobs.enabled`: a test flips the provider, and `getTransport()` rebuilds the transport on the next send because it caches by provider. Importing the module never opens an SMTP connection.

### Retries

- **Resend** retries up to three attempts, keyed on the error **name** from <https://resend.com/docs/api-reference/errors>, not on the status: a 429 is `rate_limit_exceeded` (retry, honouring `Retry-After`, capped at 5 s) or `daily_quota_exceeded` (never: retrying until tomorrow only spends budget); a 409 is a concurrent request on the same key (retry) or the key reused with a different body (never). Network errors and timeouts (10 s per request) are retried too, which is only safe because the idempotency key is the same on every attempt. A message may carry `beforeRetry`, awaited after the backoff and before each retry: a caller whose reason to send can lapse meanwhile (a bug report deleted while its delivery waits, #1251) throws there, and the send stops with that error.
- **SMTP** does not retry. SMTP has no idempotency key, so a timeout after `DATA` may have delivered, and a blind retry lands a duplicate in the recipient's mailbox. nodemailer's own timeouts (2 minutes to connect, 10 for the socket) are cut to 10 s and 30 s, so an unreachable host cannot pin a request.
- Both throw `MailDeliveryError` with `retryable`, so a caller with its own queue (a job) can decide whether trying later helps. For SMTP, `retryable` means the message provably never reached the server: the name did not resolve, the connect failed, the connection or the greeting timed out, or the server answered a 4xx. A connection that closes or goes silent mid-session is **not** retryable, because nodemailer reports a drop after the server has the whole message exactly like one after `MAIL FROM` (measured: both `ECONNECTION`, both `command: "CONN"`), and a retry of a delivered message is a duplicate. `EAUTH` and a 5xx are not retryable either.

### Secrets in the boot log

`src/index.ts` logs the whole config at boot through `loggableConfig`, which masks a key by what its name says (`src/api/lib/logger.ts`): `resendApiKey` and `smtp.password` are covered by that rule, and `tests/api/mail-config.test.ts` logs the real config with both set and fails if either value comes out.

## Templates

Every message renders through `renderEmail()` in `src/api/lib/mail/layout.ts`, from a list of blocks (`heading`, `paragraph`, `button`, `link`, `note`, `code`, `details`) and the `kind` of the message. Four things are deliberate:

- **The HTML and the text part come from the same blocks.** A text part written by hand next to the HTML drifts (a changed link, a dropped sentence), and the text part is what spam filters, plain-text clients and the console transport show.
- **Every string is escaped, translated copy included.** The API i18n instance runs with `escapeValue: false`, so a value interpolated into a catalog string arrives raw.
- **Button URLs must be absolute http(s)**; anything else throws. They come from our own code, so a relative path or a `javascript:` URL is a bug the test suite should catch, not a dead button in someone's mailbox. The renderer adds the copy-this-link fallback under every button. The button fills the column up to 360px, centered: `width="100%"`, `max-width` and auto side margins for most clients, and `align="center"` for Outlook. Outlook for Windows ignores max-width and makes only a link's text clickable, so it gets its own button inside an MSO conditional, a VML rounded rectangle 360px wide with the same colors and radius, whose whole shape is the link. The HTML button sits in the `!mso` branch, so each client renders exactly one (#1168).
- **The colour and the label say what kind of message it is.** `kind` is `account` (indigo, the default), `code` (teal, a one-time code to sign up or in) or `security` (orange: a password reset or change). It paints the dot field under the logo, the dot before the uppercase label above the title and the first dots of the row above the footer. A message that is neither passes a `label` of its own from `src/api/lib/mail/labels.ts` (task, project, organization, invitation, export, problem report) and stays indigo. The text part opens with the label.

### The look

A letter, not a card, ported from the template: white page, one left-aligned column up to 512px, the logo, a field of dots, the label, a 28px title, 16px body, a graphite button, a row of dots in place of a divider, and the footer.

- **The dot field is only table cells with `bgcolor`**, so it survives blocked images. In classic Outlook the dots turn into small squares. It is 18 columns, 258px, because the Gmail app with a non-Google account ignores `<style>` and nothing can shrink it there. It weighs about 20 KB, which counts against the 102 KB where Gmail cuts a message.
- **A word longer than the column breaks** (a task title with no spaces), so a phone never scrolls sideways.

**The palette is a copy of the app's tokens**, because mail clients do not resolve CSS custom properties. `EMAIL_THEME` is keyed by token name and `tests/api/lib/mail/layout.test.ts` holds each value to `public/index.css`, so a retheme that forgets the mail fails there. Light is the base (most clients ignore dark-mode CSS, and the ones that invert do it from a light design); dark applies through `prefers-color-scheme` where supported, including the logo swap (`logo-light.png` on light, `logo.png` on dark). Images load from `CDN_URL` (or `PUBLIC_URL`), so in development, where that is `localhost`, a real client shows no logo; Mailpit does.

The product name in the default sender, the footer and the logo's alt text is `config.appName`: `BUN_PUBLIC_APP_NAME`, falling back to the `name` in `package.json`. The server reads it at runtime, so the Dockerfile declares the build arg in the release stage too, not only in the build stage that inlines it into the bundle. Production sets `MAIL_FROM` with its own display name.

Copy lives in `src/api/locales/*.json` under `email.*`, with literal keys so `bun i18n:extract` finds them. A message is written in the locale `translate` answers in (`requestLocale()`): the request's, or the one a job sets with `inLocale`. The access messages follow the rule below.

### Language

An access message to someone with an account goes in the language **they** last used the app in, whoever made the request (fazer-ai/projects#1665): a stranger's `Accept-Language` must not decide what the owner of the address reads. Without one, the request's language decides, and when the request names none the app speaks, `DEFAULT_LOCALE` (`en` when empty, or `pt-BR`). `DEFAULT_LOCALE` also applies to everything else the server translates for a request that names no supported language.

The language is the saved one of `docs/notifications.md` (`savedLocaleOf`, `email_locale`). The app saves it when the person picks a language and as it opens in another language than the saved one, only in a page being looked at. The template keeps a `users.locale` column for this; here the preference already existed, so there is no second one.

### What the mail says about the request

The access messages (sign-up code, address that already has an account, sign-in code, reset code, password changed) carry a `details` block with when the request was made, from which browser and system, and from which IP address (`src/api/features/auth/request-origin.ts`). The time is in `DEFAULT_TIME_ZONE` (an IANA name, `UTC` when empty) and names the zone. The address is the one the rate limiters resolve. A part that is unknown has no line.

**Nothing the request wrote reaches the mail as text.** Anyone can make the server write to any address, so a raw `User-Agent` in the message would be a way to send phishing from our domain. The browser and the system are names of our own list (`deviceFromUserAgent`), and the address is printed only when it parses as one.

The message to an address that already has an account opens with what happened, that someone tried to sign up with it, and that there is nothing to do if it was not the reader. Only then come the ways in.

### Adding a message

Write a function next to the feature that returns `renderEmail({...})` (a one-time code goes in a `code` block), then `sendMail({ to, ...rendered })`. For a message that a later job run might send again, pass a stable `idempotencyKey` so Resend drops the duplicate. `sendMail` logs the provider and the provider's message id, never the recipient, which is personal data.

## Codes by mail: signup and reset

Both flows prove an address by mailing it a 6-digit code (fazer-ai/projects#632, ported from bunfire). The rules are the same in `signup.service.ts` and `password-reset.service.ts`:

- **A code lives 15 minutes and takes 5 tries.** A miss is charged to every live code of the address, not only one, so asking for ten codes does not buy ten times the guesses: the ceiling stays 5 guesses per code and 10 codes a rolling day, 50 guesses a day, about a 0.005% chance of hitting a given account. The per-IP strict rate limit ([`rate-limiting.md`](rate-limiting.md)) is a speed bump on top, not the protection.
- **One code a minute.** The client counts down 60 s before offering "send again", the server accepts a new one after 50 s, so a click the moment the counter ends is never refused by skew. Asking again does not retire the earlier code.
- **Codes are stored as a keyed HMAC** (a key derived from `JWT_SECRET`), bound to the account (reset) or the address (signup), so a leaked table does not give up the live codes.
- **The endpoints answer the same whatever happened** (sent, no account, cooldown, daily cap) and do not wait for the send, so neither the body nor the timing says whether an address has an account. A signup on an address that already has an account mails a notice with the login and reset links instead of a code. An agent's address gets nothing on either flow. In `signup_codes`, an accepted request that mails no code still writes its row, already spent: it counts toward the wait and the daily cap, and its code opens nothing (fazer-ai/projects#1030). A password reset writes a row only for an account that may reset.
- **A failed send retires its code but keeps the row**, which still counts toward the attempts and the daily cap.

**Signup** with `ACCOUNT_VERIFICATION=email` (`/signup`, `POST /api/auth/signup/start` then `POST /api/auth/signup` with the `code`) needs `SIGNUP_ENABLED=true` (or an open invite for the address, its token in `inviteToken`, fazer-ai/projects#650), an address the allowlists admit and mail on, and a `/signup` without a code is a 400. With `admin` the same gates hold minus the mail, `/signup/start` is a 403 and `POST /api/auth/signup` takes no code: the account is created pending (`email_verified_at` null, no session), and a reset by code on it verifies it with the new password ([`auth.md`](auth.md), "Account verification"). Spending the code and creating the person, with their default agent, happen in one transaction; a failed insert hands the code back. Signup codes have no account to belong to, so each request prunes the day-old rows of every address.

**Reset** (`/forgot-password`, `POST /api/auth/password/forgot`, `/password/verify`, `/password/reset`) needs mail on. Verifying the code returns a short-lived token (15 minutes, signed with a key derived for its purpose, `src/api/lib/action-token.ts`) bound to the password it was issued under, so it is single use and dies with any other password change. The reset swaps the hash with a compare-and-swap, spends every code still out in the same transaction (reset, sign-up and sign-in codes, `spendOutstandingCodes` in `src/shared/mailed-codes.ts`, under the lock that issues a code to the address, taken before the swap, so one being issued at that moment is spent too and one asked for meanwhile is issued after it), ends every session issued before it (the `pwd` fingerprint in the session JWT) and closes the person's open realtime sockets, which were authenticated at their upgrade and trusted since (`closeUserSockets` in `realtime.service.ts`, per process) and mails a "your password was changed" notice. It also serves an account that never had a password (Google only, imported, `bun set-admin`): that is how such a person sets a first one, from Settings → Security too.

With mail off (`MAIL_PROVIDER=none`), `/auth/me` answers `passwordSignupEnabled: false` and `passwordResetEnabled: false`, while `passwordLoginEnabled` stays `true` (the login needs no mail); the signup page offers Google only, the reset page tells the person to contact the administrator, and Settings → Security offers no link.

## Invites

`organization_invite` (`src/api/features/organizations/invites.emails.ts`, fazer-ai/projects#650) carries the organization's name, who invited and a button to `${PUBLIC_URL}/convite/<token>`. It is sent after the invite's transaction commits, awaited, and a refusal by the provider does not undo the invite: the answer says `delivery: "failed"` and carries the link, as it does with mail off (`delivery: "disabled"`), so the admin can pass it on. The rules of the invite itself are in `docs/organizations.md`, section 8.3.

## Tests

Every suite runs with the mail variables blanked (`tests/setup.ts`), which under `NODE_ENV=test` is the `memory` provider, so a developer's `.env` can never send a real message from a test. A test reads what was sent from `mailOutbox`, clears it with `clearMailOutbox()` in its own `beforeEach`, and asserts on its own recipient rather than on the total, since the outbox is process-wide. The SMTP transport is tested over the wire against a minimal SMTP server on a random port (`tests/api/lib/mail/smtp.test.ts`), the Resend transport against an injected `fetch` and `sleep`, never against the real API.

## Local development

With nothing configured, development mail goes to the console, codes included. To see the real HTML, start Mailpit (`docker compose --profile mail up -d`), set `SMTP_HOST=localhost`, `SMTP_PORT=1025`, `MAIL_FROM=dev@example.com`, and open <http://localhost:8025>. Mailpit's HTML check tab scores client compatibility.
