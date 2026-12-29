import { describe, expect, test } from "bun:test";
import { requestContext } from "@/api/lib/i18n";
import {
  BUTTON_ARCSIZE,
  BUTTON_MAX_WIDTH,
  EMAIL_THEME,
  escapeHtml,
  renderEmail,
} from "@/api/lib/mail/layout";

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
    const table = html.match(/<table\b[^>]*>(?=<tr><td[^>]*bgcolor=)/)?.[0];
    expect(table).toBeDefined();
    expect(table).toContain('align="center"');
    expect(table).toContain('width="100%"');
    expect(table).toMatch(
      /style="width:100%;max-width:360px;margin:8px auto 24px;"/,
    );
    const link = html.match(/<a\b[^>]*>Cancel<\/a>/)?.[0];
    expect(link).toMatch(/style="display:block;text-align:center;/);
    expect(html).toContain(`<!--[if !mso]><!-->${table}`);
    expect(html).toMatch(
      /Cancel<\/a><\/td><\/tr><\/table><!--<!\[endif\]--><p class="bf-muted" style="margin:0 0 16px;font-size:12px;line-height:18px;[^"]*">/,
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
    expect(shape).toContain("height:44px;");
    expect(shape).toContain(`arcsize="${BUTTON_ARCSIZE}%"`);
    // NOTE: VML's arcsize is a share of half the shorter side: 8px of a 44px-high shape is 8/22.
    expect(BUTTON_ARCSIZE).toBe(36);
    const accent = EMAIL_THEME.light["accent-solid"];
    expect(shape).toContain(`fillcolor="${accent}"`);
    expect(shape).toContain(`strokecolor="${accent}"`);
    expect(block).toMatch(
      new RegExp(
        `<center style="color:${EMAIL_THEME.light["accent-foreground"]};[^"]*">Cancel</center></v:roundrect>`,
      ),
    );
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
