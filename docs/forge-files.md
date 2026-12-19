# Files from GitHub and Forgejo inside a task

## In short

A link to a file on GitHub or on a configured Forgejo host, in a task's description or a comment, gets an embed under it that shows the file inside the task. The file is read with the account the person viewing connected in Profile, and with nobody else's. Nothing read is stored. Agents get only the link: no `/api/v1` route and no MCP tool returns a file's content, and the routes under `/api/forges` take a browser session and never an API key (fazer-ai/projects#1235).

## Why it reads with the viewer's account

The content of a private repository is shown only to someone the forge lets read it. Reading with an installation-wide token would show a file to every member who sees the task, including people without access to the repository, and anyone who pasted a link would be publishing the file to the whole project. With each person's own token the permission is the forge's, and the app keeps no list of repositories.

## Configuration

Each forge is on only when its OAuth app is configured. Without any, no card is drawn, Profile shows no section, and links stay plain links.

| Variable | What it is |
| --- | --- |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | a GitHub OAuth app (Settings → Developer settings → OAuth Apps), with the callback `<PUBLIC_URL>/api/forges/github/callback` |
| `FORGEJO_OAUTH_<n>_URL`, `FORGEJO_OAUTH_<n>_CLIENT_ID`, `FORGEJO_OAUTH_<n>_CLIENT_SECRET`, `FORGEJO_OAUTH_<n>_NAME` | one group per Forgejo host, numbered from 1: its address, an OAuth2 application created on it (Settings → Applications), and the name Profile shows (the host when empty). The callback is `<PUBLIC_URL>/api/forges/forgejo%3A<host>/callback` |
| `FORGE_FILE_MAX_BYTES` | the largest file shown, 512000 by default |
| `GITHUB_URL`, `GITHUB_API_URL` | only for tests, which point GitHub at a local fake |

Half a pair, a numbered URL without its app, a repeated host or an invalid URL refuse to boot, naming the variable (`src/api/features/forges/forges.settings.ts`).

The GitHub app asks for the `repo` scope, which is the only OAuth scope GitHub offers that reads a private repository: it also allows writing, and the app only reads. The token never reaches the browser. Forgejo asks for `read:repository read:user`.

## Which links get a card

`src/shared/forge-files.ts` decides, on the client and on the server alike:

- GitHub: `https://github.com/<owner>/<repo>/blob/<ref>/<path>`, with or without `#L..`.
- Forgejo, on a configured host only: `/<owner>/<repo>/src/branch|commit|tag/<ref>/<path>`.

A folder (`/tree/`), a repository page, a raw link, another host and any other forge stay plain links. Inside a file shown by a card, links stay links, so a card never opens inside another.

A branch may have slashes, so the server does not know where the ref ends: it asks the forge for the shortest ref first (`feature` with `x/a.md`, then `feature/x` with `a.md`), up to four splits. A commit is always one segment.

## Reading a file

`GET /api/forges/file?url=` (`readForgeFile`) answers `{ status }`:

| `status` | when | what the card shows |
| --- | --- | --- |
| `ok` | read; carries `content`, `markdown`, `ref` and `path` | markdown through `MarkdownView`, anything else in a monospaced block |
| `notConnected` | the person has no account on that forge | an invitation to connect, back to the same page |
| `reconnect` | the forge refused the token (revoked, or a Forgejo refresh refused) | an invitation to connect again; the connection stays marked until a new OAuth |
| `noAccess` | the forge answered 404 or 403 for every split | "Your account does not have access to this file", with the link |
| `binary` | the bytes are not UTF-8, or carry a NUL | the link |
| `tooLarge` | over `FORGE_FILE_MAX_BYTES` | the link, and nothing of the content |
| `notAFile`, `unreachable`, `unsupported` | a folder, a forge that did not answer, an address that is not a configured file link | the link |

The embed follows Atlassian's Smart Link embed: one frame whatever the state, with a header that carries the forge's mark, `owner/repo`, the path, the branch, tag or short commit, the line range of a `#L` link, and the ways out (Expand, which shows the whole file in a dialog, and Open on the forge). With the viewer's account connected the body is the file itself: markdown rendered, any other text with line numbers, clipped to a fixed height with a fade and a button to the whole file, and a `#L12-L30` link showing only those lines inline (the dialog shows the whole file with the range marked). Without a connection the body is blurred placeholder lines, never the file, under the invitation to connect, and nothing is read. A paragraph that holds such a link is drawn as a `div`, since the embed is a block a `p` cannot hold.

Long lines wrap by default, inline and in the dialog (fazer-ai/projects#1302): a card is narrow, and a line wider than it made the whole file scroll sideways, with the scrollbar under the clipped part where a mouse could not reach it. A wrapped line keeps its number on its first row and continues under the text, and a token with no break point (a URL, a hash) breaks anywhere. In a formatted markdown file the fenced code blocks wrap too, and a wide table still scrolls on its own, as on the forges. The "Wrap lines" button next to Formatted/Source turns it off for whoever wants the exact layout; then the clipped box itself scrolls sideways, so its scrollbar sits at the bottom of the visible card. The choice is the viewer's, kept in the browser under their own id (`src/client/lib/forgeFileWrap.ts`), followed by every card on the page at once, and on when the browser refuses to store it. Markdown outside a card is untouched.

A card reads its file once, the first time it comes within 200 px of the viewport with a connected account, so a long thread does not read files nobody scrolled to. Each read goes to the forge: an in-memory cache per person and address keeps the last answer and its ETag, and the next read sends `If-None-Match`, so an unchanged file costs a 304 and a changed one is read again. The cache never serves one person's answer to another, and the fetch runs with `cache: "no-store"` so no HTTP cache of the runtime does either.

A Forgejo token expires: when it has, the read first exchanges the refresh token, stores the new pair and goes on, without asking the person anything. A refused refresh marks the connection (`invalid_at`) and the card asks to connect again. A Forgejo refresh token works only once, and several cards in one task come into view together, so the refresh runs one at a time per connection: a second read waits for the first and uses the pair it stored. A refusal is checked against the stored row first, and a pair renewed meanwhile by another process is used instead of invalidating the connection.

## Connecting and disconnecting

Profile has a "Code repositories" section with one row per configured forge: Connect (or Connect again when the forge stopped accepting it) and Disconnect. Connect is a full navigation to `GET /api/forges/<key>/connect?returnTo=`, which sends the browser to the forge's authorization screen with a signed state (`action-token`, purpose `forge-oauth-state`, ten minutes) that names the person, the forge and the page to return to. The callback refuses a state minted for another person or another forge, exchanges the code, reads the account's login, and stores the tokens with `encryptJson` in `forge_connections` (one row per person and forge). `returnTo` is only ever a path of this app.

Disconnect deletes the row. The authorization stays listed on the forge until the person revokes it there.

## Data

`forge_connections` is a global table (no `org_id`, like `passkeys`), deleted with the account (`account-erasure.ts`) and never exported. `credentials` is the encrypted JSON `{ accessToken, refreshToken?, expiresAt? }`.

## Tests

- `tests/shared/forge-files.test.ts`: which addresses get a card and how a ref is split.
- `tests/api/features/forges/forges.settings.test.ts`: the configuration and its refusals.
- `tests/client/components/ForgeFileWrap.test.tsx`: wrapping on by default, the toggle on every card at once, kept per person, a browser that refuses storage, and fenced code wrapped only inside the card. Where the scrollbar sits is layout, measured in a real browser by the verifier of #1302.
- `tests/client/components/MarkdownForgeFiles.test.tsx`: the embed, one read with a connected account and none without, markdown without raw HTML, text with line numbers, the inline range and the marked range in the dialog, the invitation, the paragraph drawn as a block.
- `integration-tests/forges.test.ts`: against a fake GitHub and a fake Forgejo (`integration-tests/helpers/forges.ts`), the OAuth flow, per-person access, ETag revalidation, revocation, refresh, binary and size limits, the agent's key refused, tokens encrypted at rest.
