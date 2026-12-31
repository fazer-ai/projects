import { describe, expect, test } from "bun:test";
import { requestContext } from "@/api/lib/i18n";
import {
  BUTTON_ARCSIZE,
  BUTTON_MAX_WIDTH,
  DOT_FIELD_COLUMNS,
  EMAIL_KINDS,
  EMAIL_THEME,
  type EmailKind,
  escapeHtml,
  NEUTRAL_DOTS,
  renderEmail,
} from "@/api/lib/mail/layout";

// NOTE: the bgcolor of every cell of the dot table with this class, in order.
function dotCells(html: string, cls: string): string[] {
  const table =
    html.match(new RegExp(`<table class="${cls}"[\\s\\S]*?</table>`))?.[0] ??
    "";
  return [...table.matchAll(/<td\b[^>]*bgcolor="([^"]+)"/g)].map(
    (m) => m[1] ?? "",
  );
}

function darkCss(html: string): string {
  const from = html.indexOf("@media (prefers-color-scheme: dark)");
  return from === -1 ? "" : html.slice(from, html.indexOf("</style>", from));
}

// NOTE: reads the two token blocks the way theme-contrast.test.ts does: the
// dark defaults in `@theme static`, the light overrides in
// `html[data-theme="light"]`.
async function themeTokens() {
  const css = await Bun.file("public/index.css").text();
  const block = (start: string) => {
    const from = css.indexOf(start);
    if (from === -1) throw new Error(`missing block ${start}`);
    const end = css.indexOf("\n}", from);
    return css.slice(from, end);
  };
  const parse = (source: string) =>
    Object.fromEntries(
      [...source.matchAll(/--color-([\w-]+):\s*([^;]+);/g)].map((m) => [
        m[1],
        m[2]?.trim(),
      ]),
    );
  return {
    dark: parse(block("@theme static")),
    light: parse(block('html[data-theme="light"]')),
  };
}

describe("the email palette", () => {
  // NOTE: mail clients need literal colors, so EMAIL_THEME is a copy. This is
  // what stops a retheme of the app from leaving the mail in the old palette.
  test("every color matches its token in public/index.css", async () => {
    const tokens = await themeTokens();
    for (const scheme of ["light", "dark"] as const) {
      for (const [name, value] of Object.entries(EMAIL_THEME[scheme])) {
        expect(`${scheme} ${name}: ${value}`).toBe(
          `${scheme} ${name}: ${tokens[scheme][name]}`,
        );
      }
    }
  });
});

describe("renderEmail", () => {
  const content = {
    subject: "Subject <b>",
    preheader: "Preview line",
    blocks: [
      { type: "heading", text: "Hello <script>alert(1)</script>" },
      { type: "paragraph", text: `Tom & "Jerry"` },
      {
        type: "button",
        label: "Open",
        url: "https://app.example.com/reset-password#token=a.b-c",
      },
      { type: "note", text: "Expires soon" },
      { type: "code", text: "123 456" },
    ],
    footer: "Why you got this",
  } as const;

  // NOTE: fazer-ai/projects#1597.
  test("a sentence with a link is in both parts, escaped, and only an http(s) one", () => {
    const withLink = (url: string) =>
      renderEmail({
        ...content,
        blocks: [
          { type: "link", text: "Tom & co:", label: "Export <it>", url },
        ],
      });
    const { html, text } = withLink("https://app.example.com/a?b=1&c=2");
    expect(html).toContain("Tom &amp; co: <a ");
    expect(html).toContain('href="https://app.example.com/a?b=1&amp;c=2"');
    expect(html).toContain(">Export &lt;it&gt;</a></p>");
    expect(text).toContain(
      "Tom & co:\nExport <it>: https://app.example.com/a?b=1&c=2",
    );
    expect(() => withLink("javascript:alert(1)")).toThrow("http(s)");
  });

  test("the footer's link is in both parts, and only an http(s) one", () => {
    const withLink = (url: string) =>
      renderEmail({
        ...content,
        blocks: [...content.blocks],
        footerLink: { label: "Change it", url },
      });
    const { html, text } = withLink("https://app.example.com/settings");
    expect(html).toContain('href="https://app.example.com/settings"');
    expect(text).toContain("Change it:\nhttps://app.example.com/settings");
    expect(() => withLink("javascript:alert(1)")).toThrow();
  });

  test("escapes every interpolated string in the HTML part", () => {
    const { html } = renderEmail({ ...content, blocks: [...content.blocks] });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("Hello &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Tom &amp; &quot;Jerry&quot;");
    expect(html).toContain("<title>Subject &lt;b&gt;</title>");
  });

  test("builds the text part from the same blocks, link included", () => {
    const { text, html } = renderEmail({
      ...content,
      blocks: [...content.blocks],
    });
    expect(text).toContain("Hello <script>alert(1)</script>");
    expect(text).toContain(
      "Open:\nhttps://app.example.com/reset-password#token=a.b-c",
    );
    expect(text).toContain("Expires soon");
    expect(text).toContain("123 456");
    expect(text).toContain("Why you got this");
    // NOTE: the button, its Outlook VML twin and its copy-this-link fallback all carry the URL.
    const hrefs = html.match(
      /href="https:\/\/app\.example\.com\/reset-password#token=a\.b-c"/g,
    );
    expect(hrefs?.length).toBe(3);
    expect(html).toContain(">Preview line</div>");
  });

  // NOTE: the colour of the field, of the label's dot and of the dot row says what kind of
  // message this is, so a reader can tell a security alert from a sign-up code before reading
  // a word. Each kind uses its own colour and no other kind's: a field left in the account
  // indigo on a password-changed alert is the bug this catches.
  test("colours the dot field, the label dot and the dot row by the kind of message", () => {
    for (const kind of Object.keys(EMAIL_KINDS) as EmailKind[]) {
      const { html } = renderEmail({
        kind,
        subject: "s",
        preheader: "p",
        blocks: [{ type: "heading", text: "Title" }],
      });
      const own = EMAIL_KINDS[kind];
      const field = dotCells(html, "bf-field");
      expect(field.filter((c) => c === own.light).length).toBeGreaterThan(0);
      expect(html).toMatch(
        new RegExp(`class="bf-kind"[^>]*color:${own.light}[^>]*>&#9679;`),
      );
      expect(dotCells(html, "bf-row")[0]).toBe(own.light);
      expect(darkCss(html)).toMatch(
        new RegExp(`\\.bf-kind\\s*\\{\\s*color:\\s*${own.dark}`),
      );
      expect(darkCss(html)).toMatch(
        new RegExp(`\\.bf-d5\\s*\\{\\s*background:\\s*${own.dark}`),
      );
      // NOTE: the dark rules of the dots and of the label dot, not the whole sheet: the dark
      // link colour is the app accent, which is also the account kind's dark colour.
      const kindRules = darkCss(html)
        .split("\n")
        .filter((line) => /\.bf-(d\d|kind)\b/.test(line))
        .join("\n");
      const painted = [
        ...field,
        ...dotCells(html, "bf-row"),
        html.match(/<span class="bf-kind"[^>]*>/)?.[0] ?? "",
        kindRules,
      ].join(" ");
      for (const [other, colours] of Object.entries(EMAIL_KINDS)) {
        if (other === kind) continue;
        expect(`${kind} ${painted.includes(colours.light)}`).toBe(
          `${kind} false`,
        );
        expect(`${kind} ${painted.includes(colours.dark)}`).toBe(
          `${kind} false`,
        );
      }
    }
  });

  // NOTE: the kind colours are written down in the template (its issue 1091) and are not app tokens, so nothing else
  // holds them: a typo here would ship mail in a colour nobody chose.
  test("keeps the kind colours the issue settled", () => {
    expect(EMAIL_KINDS).toEqual({
      account: { light: "#5e6ad2", dark: "#828fff" },
      code: { light: "#0f8a7e", dark: "#3cc7b6" },
      security: { light: "#d4561c", dark: "#f08a4b" },
    });
  });

  test("labels the message with its kind, and lets the caller name it", () => {
    const plain = renderEmail({
      kind: "security",
      subject: "s",
      preheader: "p",
      blocks: [{ type: "heading", text: "Title" }],
    });
    expect(plain.html).toMatch(
      /text-transform:uppercase[^>]*>[^<]*<span class="bf-kind"/,
    );
    expect(plain.html).toContain("Security");
    // NOTE: the text part says it too, first.
    expect(plain.text).toStartWith("Security alert\n\nTitle");
    const named = renderEmail({
      kind: "account",
      label: "Bug <report>",
      subject: "s",
      preheader: "p",
      blocks: [{ type: "heading", text: "Title" }],
    });
    expect(named.html).toContain("Bug &lt;report&gt;");
    // NOTE: no kind means an account message, in indigo.
    const fallback = renderEmail({ subject: "s", preheader: "p", blocks: [] });
    expect(dotCells(fallback.html, "bf-row")[0]).toBe(
      EMAIL_KINDS.account.light,
    );
  });

  // NOTE: the Gmail app with a non-Google account ignores <style>, so the field cannot rely
  // on a media query to shrink: at 320px, with the page's 16px side padding, it has 288px.
  test("draws the field from table cells narrow enough for a 320px screen without CSS", () => {
    const { html } = renderEmail({ subject: "s", preheader: "p", blocks: [] });
    const field =
      html.match(/<table class="bf-field"[\s\S]*?<\/table>/)?.[0] ?? "";
    expect(field).not.toMatch(/<img|<svg|background-image/);
    const rows = field.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows) {
      const cells = row.match(/<td\b/g)?.length ?? 0;
      expect(cells).toBe(DOT_FIELD_COLUMNS);
    }
    const spacing = Number(field.match(/cellspacing="(\d+)"/)?.[1]);
    const dot = Number(field.match(/<td[^>]*width="(\d+)"/)?.[1]);
    expect(
      DOT_FIELD_COLUMNS * dot + (DOT_FIELD_COLUMNS + 1) * spacing,
    ).toBeLessThanOrEqual(288);
    expect(html).toMatch(/<td class="bf-outer"[^>]*style="padding:\d+px 16px /);
    // NOTE: dense on the left, dissolving to the right.
    const strong = (half: "left" | "right") =>
      rows.reduce((sum, row) => {
        const cells = [...row.matchAll(/bgcolor="([^"]+)"/g)].map(
          (m) => m[1] ?? "",
        );
        const mid = Math.floor(cells.length / 2);
        const part = half === "left" ? cells.slice(0, mid) : cells.slice(mid);
        return sum + part.filter((c) => !NEUTRAL_DOTS.includes(c)).length;
      }, 0);
    expect(strong("left")).toBeGreaterThan(strong("right"));
    // NOTE: and the tail is the white it dissolves into: at most a loose dot or two coloured.
    const tail = rows.reduce((sum, row) => {
      const cells = [...row.matchAll(/bgcolor="([^"]+)"/g)].map(
        (m) => m[1] ?? "",
      );
      return (
        sum + cells.slice(-3).filter((c) => !NEUTRAL_DOTS.includes(c)).length
      );
    }, 0);
    expect(tail).toBeLessThanOrEqual(2);
  });

  // NOTE: a one-time code reads in groups (482 913) and stays text, so it can be selected and
  // pasted; the code input strips the space. The text part keeps it as the caller wrote it.
  test("groups a one-time code in threes and keeps it as text", () => {
    const { html, text } = renderEmail({
      kind: "code",
      subject: "s",
      preheader: "p",
      blocks: [{ type: "code", text: "482913" }],
    });
    expect(html).toMatch(/class="bf-code"[^>]*font-size:36px[^>]*>482 913</);
    expect(text).toContain("482913");
    expect(
      renderEmail({
        subject: "s",
        preheader: "p",
        blocks: [{ type: "code", text: "AB12C" }],
      }).html,
    ).toContain(">AB12C<");
  });

  // NOTE: a task title with no spaces would stretch the letter past a phone's screen.
  test("lets a word longer than the column break", () => {
    const { html } = renderEmail({
      subject: "s",
      preheader: "p",
      blocks: [{ type: "heading", text: "x".repeat(200) }],
      footer: "y".repeat(200),
    });
    expect(html).toMatch(/<td style="[^"]*word-break:break-word;[^"]*">\n<h1/);
    expect(html).toMatch(
      /<td style="[^"]*word-break:break-word;[^"]*">\n<p class="bf-muted"[^>]*>y/,
    );
  });

  // NOTE: #1168, the button fills the email's column up to 360px and sits in its middle:
  // `width="100%"` with `max-width` and auto side margins, `align="center"` too. The
  // HTML button is what every client but Outlook for Windows sees (`<!--[if !mso]><!-->`).
  test("fills the column up to 360px, centered, and leaves its fallback link as it was", () => {
    const { html } = renderEmail({
      subject: "s",
      preheader: "p",
      blocks: [{ type: "button", label: "Cancel", url: "https://a.example/x" }],
    });
    expect(BUTTON_MAX_WIDTH).toBe(360);
    const table = html.match(/<table\b[^>]*>(?=<tr><td class="bf-btn")/)?.[0];
    expect(table).toBeDefined();
    expect(table).toContain('align="center"');
    expect(table).toContain('width="100%"');
    expect(table).toMatch(
      /style="width:100%;max-width:360px;margin:32px auto;"/,
    );
    const link = html.match(/<a\b[^>]*>Cancel<\/a>/)?.[0];
    expect(link).toMatch(/style="display:block;text-align:center;/);
    expect(html).toContain(`<!--[if !mso]><!-->${table}`);
    expect(html).toMatch(
      /Cancel<\/a><\/td><\/tr><\/table><!--<!\[endif\]--><p class="bf-muted" style="margin:0 0 16px;font-size:13px;line-height:20px;[^"]*">/,
    );
  });

  // NOTE: Outlook for Windows makes only an <a>'s text clickable, so inside the MSO
  // conditional the button is a VML rounded rectangle whose whole shape carries the href, 360px
  // wide in a centered table, with the HTML button's colors and radius. The HTML button sits in
  // the `!mso` branch, so each client gets exactly one.
  test("gives Outlook for Windows a VML button whose whole shape is the link", () => {
    const url = "https://a.example/s/42/settings/general?exclusao=17#exclusao";
    const { html } = renderEmail({
      subject: "s",
      preheader: "p",
      blocks: [{ type: "button", label: "Cancel", url }],
    });
    const mso = html.match(/<!--\[if mso\]>([\s\S]*?)<!\[endif\]-->/g) ?? [];
    const vmlBlocks = mso.filter((b) => b.includes("v:roundrect"));
    expect(vmlBlocks.length).toBe(1);
    const block = vmlBlocks[0] as string;
    expect(block).toContain(
      '<table role="presentation" align="center" width="360"',
    );
    const shape = block.match(/<v:roundrect\b[^>]*>/)?.[0] ?? "";
    expect(shape).toContain(`href="${escapeHtml(url)}"`);
    expect(shape).toContain("width:360px;");
    expect(shape).toContain("height:46px;");
    expect(shape).toContain(`arcsize="${BUTTON_ARCSIZE}%"`);
    // NOTE: VML's arcsize is a share of half the shorter side: 10px of a 46px-high shape is 10/23.
    expect(BUTTON_ARCSIZE).toBe(43);
    const graphite = EMAIL_THEME.light["text-primary"];
    expect(shape).toContain(`fillcolor="${graphite}"`);
    expect(shape).toContain(`strokecolor="${graphite}"`);
    expect(block).toMatch(
      new RegExp(
        `<center style="color:${EMAIL_THEME.light["accent-foreground"]};[^"]*">Cancel</center></v:roundrect>`,
      ),
    );
    // NOTE: dark mode inverts the HTML button, or it would vanish into the page.
    expect(html).toMatch(/<td class="bf-btn"[^>]*bgcolor="#1c1c1a"/);
    expect(darkCss(html)).toMatch(/\.bf-btn\s*\{\s*background:\s*#f7f7f5/);
    // NOTE: outside the conditionals no VML is left, and the HTML button is the only one.
    const outside = html.replace(/<!--\[if mso\]>[\s\S]*?<!\[endif\]-->/g, "");
    expect(outside).not.toContain("v:roundrect");
    expect(outside.match(/>Cancel<\/a>/g)?.length).toBe(1);
  });

  test("refuses a button URL that is not absolute http(s)", () => {
    for (const url of ["/reset", "javascript:alert(1)", "mailto:a@b.test"]) {
      expect(() =>
        renderEmail({
          subject: "s",
          preheader: "p",
          blocks: [{ type: "button", label: "x", url }],
        }),
      ).toThrow();
    }
  });

  test("renders in the request's locale", () => {
    const { html } = requestContext.run({ locale: "pt-BR" }, () =>
      renderEmail({
        subject: "s",
        preheader: "p",
        blocks: [{ type: "button", label: "x", url: "https://a.example" }],
      }),
    );
    expect(html).toContain('<html lang="pt-BR"');
    expect(html).toContain("Se o botão não funcionar");
  });

  test("escapeHtml covers the five characters that matter", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});
