# Product guides: `docs/site/`

## In short

the product guides in `docs/site/{en,pt-BR}` (fazer-ai/projects#889, port of fullstack#632), published by docs.fazer.ai: MDX plus a `meta.json` per folder, `editions` in every page's frontmatter, the same pages by the same paths in both locales, and `bun docs:check` (in `bun check`, the pre-commit hook and the `ci` job), which refuses MDX that does not compile, a dead internal link and a cited `/api` route missing from `openapi.json`. Read before adding or changing a guide, or a route a guide cites.

The guides a person who uses or operates the app reads, published by the docs site (`docs.fazer.ai`, a Fumadocs build that only aggregates and presents). They live in the product's repository so a guide changes in the same pull request as the feature it describes, under the same review and the same gates (fazer-ai/projects#889, a port of the template's fullstack#632). The other files in `docs/` are for whoever changes the code and are never published.

## Layout

```text
docs/site/
  en/
    meta.json            navigation of the locale
    index.mdx            introduction, editions and plans
    getting-started.mdx
    guides/              meta.json + agents and MCP, the REST API and keys, the export, recurrence and reminders
    self-hosted/         meta.json + overview, Docker Compose, source code and own image, the tutorial from scratch on a VPS
  pt-BR/                 the same pages, written in Portuguese
```

Every locale has the same set of pages, by the same paths (the site switches language by path), so the file names are English in both locales. The pt-BR pages came from the projects section of fazer-ai/docs (`content/docs/projects/`), which this folder replaces as the source.

## A page

```mdx
---
title: Connect an agent through MCP
description: One sentence on what the page covers.
editions: [Free, Pro, Cloud]
---

Plain Markdown. Link other pages relatively, to the file: [sign-in](./sign-in.mdx).
Cite routes with the spec's prefix, in code: `GET /api/health/ready`.
```

- `title` is required, `description` optional.
- `editions` is required: a non-empty list of `Free`, `Pro` and `Cloud`, the editions the page applies to. The site shows it as a badge. Self-hosting pages are `[Free, Pro]`, since a Cloud instance is operated by fazer.ai.
- The body is MDX, so `<`, `>`, `{` and `}` outside code are syntax. A capitalized element must be a component the docs site provides (`SITE_COMPONENTS` in `scripts/lib/docs-site.ts`: Fumadocs' defaults, such as `Callout`, `Cards` and `Card`), or it compiles to a lookup that fails only when the site renders the page. Lowercase elements are plain HTML. Attributes must be literal strings, which the check reads, never a JavaScript expression. Link another page with a Markdown link: an element's `href` or `src` to a `.mdx` file is refused, because only Markdown links go through the site's renderer that turns a source path into the page's address.

## Images

A screenshot sits beside the page that shows it, in the same locale, as `.png`, `.jpg` or `.webp` of at most 1 MB, and its name ends with the locale's suffix: `-pt` in `pt-BR`, `-en` in `en` (`credencial-pro-pt.png`, `credencial-pro-en.png`). The page links it relatively, `![The dialog](./credencial-pro-en.png)` or `<img src="./credencial-pro-en.png" />`. The docs site writes both locales of a page into one folder (`x.mdx` and `x.en.mdx`) and copies the images there as they are, so the suffix is what keeps the two screenshots of one page apart, and a relative link reaches the image with no rewrite (fazer-ai/projects#1074, and the sync in fazer-ai/docs). An image with an address (`https://...`) is judged as a link.

Images are decided per section, not per page. Each `##` section is read against the source code: when a screen of the app is what the section teaches, the section shows that screen. When the section carries a concept a diagram explains (how the pieces of an installation connect, where a request goes), it shows the diagram. A section goes without an image only when one would add nothing, would confuse, or would be too basic (a single obvious button, a list of settings already named in the text). There is no quota per page. A screenshot of a terminal is always in the dark theme. The decision for each section of the projects pages, with the reason, lives in the issue or PR that made it, so the next change to a screen knows which images to retake (fazer-ai/projects#1097).

## `meta.json`

The Fumadocs navigation of one folder. Each locale's root has one, and a subfolder may have its own.

```json
{ "title": "Guides", "pages": ["sign-in", "mcp", "bug-reports"] }
```

`pages` holds page names (the file without `.mdx`), subfolder names, `---Label---` separators, `...` (everything not listed) and `...folder` (the folder's items inlined). Without a bare `...`, a page or subfolder the list leaves out is hidden from the navigation, which the check refuses.

## The check: `bun docs:check`

`scripts/docs-site-check.ts`, with the rules in `scripts/lib/docs-site.ts` and their tests in `tests/scripts/docs-site.test.ts`. It runs in `bun check`, in the pre-commit hook and in the `ci` job of `ci.yml`, and it fails, naming the file (and the line, for the body), when:

- a page does not compile as MDX. The compiler is `@mdx-js/mdx` with `remark-gfm`, as the site's Fumadocs build calls it, so a page that passes here compiles there and a table is read cell by cell.
- the frontmatter is missing, is not YAML, has no `title`, or its `editions` is missing, empty, repeated or outside `Free`, `Pro`, `Cloud`.
- an internal link reaches no page of the same locale. A link is internal when it has no scheme (`https:`, `mailto:`) and is not an anchor (`#...`). It resolves against the page's folder, with or without `.mdx`, a folder stands for its `index.mdx`, a link that is only a query stays on the page, and a malformed percent escape is named as such. A site-absolute path (`/docs/...`) is refused, since where the site mounts the product is not visible from here, and so is a link that leaves the locale's folder. Anchors are not checked.
- an `http(s)` link has a character that is not part of an address: anything outside RFC 3986's characters and letters, and the apostrophe. A bare URL is linked up to the next space, and only the ASCII punctuation at its end is given back to the sentence, so `“… https://docs.fazer.ai/x.md”` links to `x.md”`, a 404 (fazer-ai/projects#1113). Use straight quotes around a bare URL, or write a Markdown link. A character that does belong to the address is percent-encoded.
- a page cites a route that is not in `openapi.json`, anywhere it renders text: the body, the code, a link's destination, title and alt, an element's literal attributes and the frontmatter's strings. A citation is the spec's server prefix (`/api`, from `servers[0].url`) followed by a path, in text or code, optionally right after a method (`GET /api/...`, then the method must exist on that route) or glued to an origin (`http://127.0.0.1:3000/api/...`). A path parameter matches any segment, and `{id}` or `:id` in the guide matches a parameter, but an exact path of the spec wins over a templated one, as in the router (`DELETE /api/v1/tasks/trash` is judged on `/v1/tasks/trash`, not on `/v1/tasks/{id}`). The citation runs to the first space or closing delimiter and loses trailing punctuation, the query and the fragment. What is left must be plain path segments (letters, digits, `-_.~{}:%`), and anything else (`/api/health+x`) is refused as unreadable instead of being validated by its prefix. A paragraph, heading or table cell is read as one run of text, so a method in plain text before a path in inline code still counts. The prefix alone (`/api`, `/api/*`) names no route and is not checked.
- a page uses what MDX evaluates as JavaScript: an expression (`{...}`), an `import` or `export`, a spread or an expression-valued attribute on an element. What renders from them cannot be read, so it is refused. An element's literal `href` and `src` are checked as links, and every literal attribute is scanned for routes.
- a `meta.json` is not valid JSON, lists a page or folder that does not exist, or hides one (above).
- a locale is missing (`en` and `pt-BR` are required), has no root `meta.json`, or has a page the `en` locale lacks, or lacks one it has.
- an image is missing its locale's suffix or passes 1 MB, or a page shows one that is not beside it in the same locale (a site-absolute path included).
- a file that is neither a page, a `meta.json` nor an image sits in `docs/site/`.

## CI

`docs/site/` is code for the change classifier of `ci.yml` (the `is_prose` case reads only `.claude/*` and a root `*.md` as prose, so every path under `docs/` is code here): a pull request that only touches a guide still runs the `ci` job, where the check runs. A broken guide in a guide-only pull request is exactly what the check exists to stop. A change to `openapi.json` also runs it, so removing a route a guide cites fails in the same pull request.

## The release: from a tag to docs.fazer.ai

A published release sends its documentation to the docs site (fazer-ai/projects#671, the product half of fazer-ai/docs#8). The `docs-package` job of `.forgejo/workflows/publish-image.yml` runs only for a `release` event that `release-gate` lets publish (not a pre-release, nor the edit of an old release, nor a tag that is not a version), and only in the master tree (the Pro mirror would send the same documentation again).

1. `bun scripts/docs-package.ts --version <tag> --out <folder>` writes `openapi.json`, `openapi.pt-BR.json` and `docs-site-<tag>.tar.gz`, whose one top folder `docs-site-<tag>/` holds the locales as they are in `docs/site/` plus a `manifest.json` naming the product, the version and the locales.
2. `bun scripts/docs-release.ts <folder>` attaches the three files to the release, replacing assets of the same name, and then dispatches the docs site's sync workflow with three inputs: `product` (`DOCS_PRODUCT`, else `name` in `package.json`), `version` (the tag) and `assets_url` (`<server>/<owner>/<repo>/releases/download/<tag>`, where each file is found by its name).

Where the dispatch goes, as repository variables of this repo, each with a default when unset: `DOCS_API_URL` (`https://git.fazer.ai/api/v1`), `DOCS_REPO` (`fazer-ai/docs`), `DOCS_WORKFLOW` (`sync.yml`), `DOCS_REF` (`main`) and `DOCS_PRODUCT`. The secret `DOCS_DISPATCH_TOKEN` authenticates it: a Forgejo token restricted to the docs repository (`repositories` on the token) with the `write:repository` scope, held by an account with write access to that repository and nothing else. It only dispatches: the docs site's workflow downloads the assets with a credential of its own, a token restricted to this repository with `read:repository` (`ASSETS_TOKEN` in fazer-ai/docs), since this repository is private and neither the docs job's token nor `DOCS_DISPATCH_TOKEN` can read its releases.

**A sync that was not dispatched fails the job, on purpose.** No secret, a refused dispatch or an unreachable docs forge each end the job red with an `::error` annotation, after the assets are attached. No other job needs `docs-package`, so the image, its tags and the release are untouched. A red job shows on the run and the forge notifies about it, which a warning in the log never did. A failed upload fails the job too, before anything is dispatched.

**When the job fails, the step that failed decides what to do.** A failure in the packaging step or in an upload means the release may be missing an asset (a rerun deletes the old copy before it uploads the new one): fix the cause and re-run the job, which packages, attaches all three files and dispatches again. Never run the sync by hand then, since it would read a release without its files. A failure in the dispatch alone (the step logs `dispatch skipped` or `dispatch failed` after every `attached` line) leaves the three assets on the release: fix the cause (the secret, the variables, the docs forge) and re-run the job, or run the docs repository's `sync.yml` by hand with the same three inputs, `product`, `version` (the tag) and `assets_url` (the release's download URL above).

## Text

The guides are authored text for readers outside the team, so their prose is drafted by Codex from a brief with the facts checked against the code, and edited, never rewritten, by whoever opens the pull request. The pt-BR pages are the source here (they came from fazer-ai/docs, already reviewed), and the en pages were drafted by Codex from them.

A prose paragraph holds at most 3 sentences and 60 words, in both locales and on every page (fazer-ai/projects#1091). A longer one is split into smaller paragraphs, turned into a numbered list when it is a sequence of steps on a screen, or folded into a `<details>` block when it is detail most readers skip. Lists, tables, code and headings are not paragraphs, a paragraph inside a list item belongs to its step, and a paragraph inside `<details>` still counts. `tests/scripts/docs-paragraphs.test.ts` sweeps every page and names each paragraph over the rule by file, line, sentences and words. The counter is `scripts/lib/docs-paragraphs.ts`, where a code span is one word and its dots end no sentence, and a bold screen name ends no sentence when a lowercase word follows it (`**Forgot your password?** needs mail` is one sentence, `**Back up first.** Stop the app.` is two), and the text of a one-line component (`<Callout>…</Callout>`, `<p>…</p>`) is a paragraph too.
