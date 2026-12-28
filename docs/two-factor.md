# Two-step verification (TOTP)

Ported from bunfire in fazer-ai/projects#633 (part 3 of #624). Optional per account, for people only (an agent never holds a session, and `users_agent_no_second_factor_check` keeps every 2FA column null on an `AGENT` row), turned on from Settings → Security. After a correct password, the login asks for a 6-digit code from an authenticator app, or one of ten single-use recovery codes. Code lives in `src/api/features/auth/two-factor.service.ts`, `two-factor.controller.ts` and `src/api/lib/totp.ts`.

## The login is two requests

`POST /auth/login` with the right password, on an account with 2FA, sets **no cookie**. Like every password route, the 2FA routes take a JSON body only (415 otherwise). It answers `{ twoFactorRequired: true, twoFactorToken }`. `POST /auth/login/2fa { token, code }` checks the code and only then calls `setAuthCookie`.

The pending token is an action token (`src/api/lib/action-token.ts`) with purpose `login-2fa`, so it signs with **its own key derived from `JWT_SECRET`**: it can never pass as a session cookie, and a session cookie can never pass as it. It lives 5 minutes and carries:

- `cid`: the `two_factor_challenges` row that counts this login's wrong codes;
- `pwd`: the password fingerprint (see `passwordFingerprint`), so a password change between the two steps voids it.

Every way the pending login can be dead (expired, used, out of attempts, password changed, 2FA turned off meanwhile, the account deactivated meanwhile) answers the same 401 and the client goes back to the password. On the client the code step goes under the lock every logout takes (`signInExclusive`), as the password sign-in does.

## Codes

- **TOTP** is RFC 6238 with the defaults every app understands: SHA-1, 6 digits, 30-second steps. Written over `node:crypto`; the RFC's test vectors pin it (`tests/api/lib/totp.test.ts`).
- **Drift:** one step either side of the server clock, no more.
- **Single use:** `users.totp_last_step` stores the step of the last accepted code, and a code at or before it is refused. That is what stops a code seen over a shoulder, or in a log, from being replayed inside its window, and it also refuses an older code still inside the drift window once a newer one went through.
- **Recovery codes:** 10, `xxxxx-xxxxx` from a 31-symbol alphabet without look-alikes (about 49 bits each). Stored as an HMAC keyed off `JWT_SECRET`, like the reset codes. Each works once. Regenerating replaces the whole set. They are returned once, at enrollment or regeneration, and never again.
- **The secret** is stored as `encryptJson` ciphertext (`ENCRYPTION_KEY`): it is a credential, not a setting. Rotating `ENCRYPTION_KEY` without migrating it turns 2FA off in practice for every account (the code can no longer be checked), so plan it like any other encrypted column.

All checks run under a `SELECT ... FOR UPDATE` on the user row, so two requests carrying the same code cannot both pass.

## The budget

Same model as the reset code in [`email.md`](email.md): what stops six digits from being guessed is how many guesses one **account** gets, whatever the number of IPs.

- 5 wrong codes per pending login, then it is dead.
- 50 wrong codes per account per day, counting the login step and every code typed in Settings (confirming the enrollment, disable, regenerate, adding a passkey). Past that, every code check answers 403, and the message points at the other ways in (a passkey, Google), since a password reset does not lift it.

Fifty guesses at a code valid for three steps is about a 0.015% chance a day for someone who already has the password. The strict IP bucket (`STRICT_RATE_LIMIT_PER_MIN`) covers every 2FA route on top, as a speed bump.

The daily count is per account, **whatever the password**. Counting only under the current password looks kinder to the owner (a reset would hand back the day someone with the password burned), but a reset by code needs no second factor and mints a new hash even for the same password, so anyone holding the mailbox and the password could refill the budget at will. The cost is that whoever has the password can lock the password login for up to a day (rolling); passkeys and Google still sign in, and a reset of the password stops that person from doing it again.

## Which logins ask for it

| Login | Second step | Why |
| --- | --- | --- |
| Password | Yes | It is what 2FA protects. |
| Passkey | No | User verification is required, so a passkey is already two factors. GitHub treats it the same way ("passkeys satisfy both password and 2FA requirements"). |
| Google | No | Unchanged by #633: trust Google's own 2FA. **Trade-off:** with Google linked, the code here only guards the password route, and a compromised Google account gets in without it. The Settings copy says this when Google sign-in is enabled. |
| MCP OAuth | Inherited | Consent rides on the session cookie, which only exists after the login above. Nothing in `src/api/features/mcp/` checks a password. |


**Adding a passkey with the password as proof also asks for a code** when 2FA is on. A passkey later signs in without one, so without this a stolen session plus a phished password would plant a permanent way around the second factor. A fresh Google sign-in as the proof needs no code, as a Google login needs none. The exemption follows the proof that is actually verified: a request carrying a password is checked by the password, so a Google field sent next to it does not exempt it.

## What does not change

- **Turning 2FA on does not sign out other sessions.** Sessions are bound to the password fingerprint only (`src/api/lib/password-fingerprint.ts`), and folding a 2FA marker into it would touch every caller of the fingerprint. To end the other sessions, reset the password, which revokes all of them. The confirmation step in Settings says so.
- **A password reset by code neither turns 2FA off nor skips it.** A reset does not sign anyone in, and the login that follows asks for the code. Bunfire clears 2FA when an unverified address is taken back (its #276); projects has no unverified password account (a signup spends a mailed code, a Google sign-in needs `email_verified`), so that path does not exist here.
- **Accounts without a password cannot turn it on.** There is no password login for it to protect.

## Turning it on and off

Every change needs proof beyond the session, because a stolen cookie that could turn 2FA on with its own app would lock the owner out of the password login. The confirmation also re-checks, under the row lock, that the session's password fingerprint is still the account's: a request from a session that a password change revoked while it ran is refused (401).

- **Enroll:** `POST /auth/2fa/enroll { password }` stores a pending secret and returns it as text plus the `otpauth://` URI for the QR code. `POST /auth/2fa/enroll/confirm { code }` turns 2FA on only when a code from that secret checks out. It records that code's step (so it cannot be replayed at the next login) and returns the recovery codes.
- **Disable:** `POST /auth/2fa/disable { password, code }`. The code can be a recovery code.
- **Regenerate:** `POST /auth/2fa/recovery-codes { password, code }`.

## Locked out

`bun reset-2fa <email>` (`scripts/reset-2fa.ts`) clears the account's 2FA (secret, recovery codes) and the account's wrong-password count ([`rate-limiting.md`](rate-limiting.md)), and leaves the password and sessions alone. Both happen in one transaction: if the database refuses to delete the count, the script fails and the 2FA stays on. The person signs in with the password and can turn 2FA back on. A shell on the server is the proof, as for `bun set-admin`. There is deliberately no button for it on the Admin screen: a stolen admin session could then strip the second factor from every account.

## Not built

- An env var that requires 2FA for `ADMIN` accounts.
- An activity entry for turning it on or off: both are logged (`Two-step verification turned on/off`, with the user id), and the activity feed stays about tasks and projects. Requiring it means a forced enrollment step at login, which is its own piece of work.
