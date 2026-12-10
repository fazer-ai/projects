// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). What the server and the page agree
// on about an invite by e-mail: its link and the shape of its token. No imports: the page reads the
// token off an address it is sent back to after signing in.

// NOTE: how long an invite admits someone, from the moment it was last sent.
export const INVITE_TTL_DAYS = 7;

// NOTE: 32 random bytes, base64url without padding.
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const INVITE_PATH_PREFIX = "/convite/";

// NOTE: the page an invite's link opens, at the root of the app (it names an invite, not an
// organization).
export function invitePath(token: string): string {
  return `${INVITE_PATH_PREFIX}${token}`;
}

// NOTE: the invite a sign-in or sign-up screen is on its way to, read off the address it goes back to
// after (`?redirect=/convite/<token>`), or null for any other destination. The account the person
// creates there is admitted by that invite (section 8.3), so the screen sends the token along.
export function inviteTokenOfPath(
  path: string | null | undefined,
): string | null {
  if (!path?.startsWith(INVITE_PATH_PREFIX)) return null;
  const token = (path.slice(INVITE_PATH_PREFIX.length).split(/[/?#]/, 1)[0] ??
    "") as string;
  return INVITE_TOKEN_PATTERN.test(token) ? token : null;
}

// NOTE: an address with every invite token in it replaced, for whatever writes an address down (the
// access log, the error log, an error report). The token is the invite: anyone who reads it in a log
// can open the invite's page, which is why the database keeps only its hash (Codex r3 on #798). It
// rides in the page's path, in the API's, and percent-encoded in a sign-in page's `?redirect=`.
// The router and the page decode what they match, and the page's router ignores case, so any
// spelling that opens the invite (`%41` for an `A`, `/%63onvite/`, `/CONVITE/`, an encoded
// redirect) is matched after the same decoding (Codex r5 and r6 on #798), and everything after the
// prefix up to the next delimiter goes. An address with no invite in it is returned as it was.
const INVITE_TOKEN_IN_ADDRESS = /(\/convite\/|\/auth\/invites\/)[^/?#&\s]+/gi;

// NOTE: percent-escapes of ASCII only, so a multi-byte character stays as it was; repeated, since a
// redirect carries its address encoded once more.
function decodeAscii(address: string): string {
  let current = address;
  for (let pass = 0; pass < 3; pass++) {
    const next = current.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === current) break;
    current = next;
  }
  return current;
}

export function redactInviteTokens(address: string): string {
  const decoded = decodeAscii(address);
  INVITE_TOKEN_IN_ADDRESS.lastIndex = 0;
  if (!INVITE_TOKEN_IN_ADDRESS.test(decoded)) return address;
  return decoded.replace(INVITE_TOKEN_IN_ADDRESS, "$1[token]");
}

// NOTE: the address an invite is for, as a refusal to someone else shows it: the first character of
// the local part and the whole domain (`a***@cliente.example`), enough for the person to recognize
// which of their addresses it is without spelling it out to whoever holds the link.
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email[0]}***${email.slice(at)}`;
}
