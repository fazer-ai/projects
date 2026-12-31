import { requestLocale, translate } from "@/api/lib/i18n";
import config from "@/config";

// NOTE: the app palette, copied from the tokens in `public/index.css` because
// mail clients do not resolve CSS custom properties: every color has to be a
// literal in an inline style. Keyed by token name so
// tests/api/lib/mail/layout.test.ts can hold each value to the stylesheet; a
// retheme that forgets this file fails there instead of shipping mail in the
// old colors. Light is the base (most clients ignore dark-mode CSS, and the
// ones that apply their own inversion do it from a light design); dark is
// applied through `prefers-color-scheme` where the client supports it.
export const EMAIL_THEME = {
  light: {
    "bg-primary": "#f5f5f4",
    "bg-secondary": "#ffffff",
    border: "#e8e8e6",
    "text-primary": "#1c1c1a",
    "text-secondary": "#45443f",
    "text-muted": "#66655f",
    accent: "#4b55c8",
    "accent-solid": "#5e6ad2",
    "accent-foreground": "#ffffff",
  },
  dark: {
    "bg-primary": "#0f0f0e",
    "bg-secondary": "#151514",
    border: "#ffffff12",
    "text-primary": "#f7f7f5",
    "text-secondary": "#c9c8c4",
    "text-muted": "#979690",
    accent: "#828fff",
    "accent-solid": "#5e6ad2",
    "accent-foreground": "#ffffff",
  },
} as const;

// NOTE: the colour of each kind of message. It paints the dot field under the logo, the dot
// before the uppercase label and the first dots of the row above the footer, so the reader
// tells an alert from a code before reading a word. These are not app tokens: they exist only
// in mail. `account` is the app's accent (the light accent-solid and the dark accent).
export const EMAIL_KINDS = {
  account: { light: "#5e6ad2", dark: "#828fff" },
  code: { light: "#0f8a7e", dark: "#3cc7b6" },
  security: { light: "#d4561c", dark: "#f08a4b" },
} as const;

export type EmailKind = keyof typeof EMAIL_KINDS;

// NOTE: the two neutral tones of the dot field, light and dark, before the four tones of the
// kind's colour. They sit between the page and the border so the field reads as texture.
export const NEUTRAL_DOTS: readonly string[] = [
  "#f1f1ef",
  "#e4e4e1",
  "#1a1a19",
  "#262624",
];

const FONT_STACK =
  "Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO_STACK =
  "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

export type EmailBlock =
  | { type: "heading"; text: string }
  | { type: "paragraph"; text: string }
  // NOTE: a call to action. The renderer adds the copy-this-link fallback
  // under it, in both parts, so no template can forget it.
  | { type: "button"; label: string; url: string }
  // NOTE: secondary text: expiry, "ignore this if it wasn't you".
  | { type: "note"; text: string }
  // NOTE: a value the reader copies by hand (a one-time code).
  | { type: "code"; text: string }
  // NOTE: labelled facts, one per line (when a request was made, from where).
  | {
      type: "details";
      title: string;
      rows: { label: string; value: string }[];
    }
  // NOTE: fazer-ai/projects#1597. A sentence that ends in a second action's link, under the message's
  // button: the export offered beside the cancel of a deletion.
  | { type: "link"; text: string; label: string; url: string };

export interface EmailContent {
  // NOTE: what kind of message this is, which picks its colour (EMAIL_KINDS).
  // A one-time code is `code`, a security alert (a changed password) is
  // `security`, everything else `account`, with a `label` of its own.
  kind?: EmailKind;
  // NOTE: the small uppercase label above the title. Defaults to the kind's name.
  label?: string;
  subject: string;
  // NOTE: the preview line inbox lists show after the subject. Without it
  // clients show the first text they find, usually the alt text of the logo.
  preheader: string;
  blocks: EmailBlock[];
  // NOTE: why the reader got this message. Rendered above the brand line.
  footer?: string;
  // NOTE: where the reader changes that, a link after the footer in both parts.
  footerLink?: { label: string; url: string };
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

// NOTE: every string reaching the HTML goes through this, translated copy
// included: the API i18n instance runs with `escapeValue: false`, so a value
// interpolated into a catalog string (a user's name) arrives raw.
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

// NOTE: refuses anything but http(s). The URLs come from our own code, so a
// `javascript:` or a relative path here is a bug, and throwing surfaces it in
// the test suite instead of mailing a dead or hostile button.
function assertHttpUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Email button URL is not absolute: "${url}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Email button URL must be http(s): "${url}"`);
  }
  return parsed.toString();
}

function assetBaseUrl(): string {
  return config.publicUrl.replace(/\/$/, "");
}

const light = EMAIL_THEME.light;
const dark = EMAIL_THEME.dark;
const GRAPHITE = light["text-primary"];
const INVERTED = dark["text-primary"];

// NOTE: #1168, the button fills the column up to this width, centered.
export const BUTTON_MAX_WIDTH = 360;
// NOTE: the button's height (13px padding around a 20px line) and radius, which the Outlook
// VML button repeats: VML takes the radius as a share of half the shape's shorter side.
const BUTTON_HEIGHT = 46;
const BUTTON_RADIUS = 10;
export const BUTTON_ARCSIZE = Math.round(
  (BUTTON_RADIUS / (BUTTON_HEIGHT / 2)) * 100,
);

// NOTE: the dot field. The Gmail app with a non-Google account ignores <style>, so the field
// has no media query to shrink it: 18 dots of 8px with 6px between them is 258px, inside the
// 288px a 320px screen leaves after the page's 16px padding. On a wide screen it covers the
// left half of the column and dissolves into the white, like the mark of the logo.
export const DOT_FIELD_COLUMNS = 18;
const DOT_FIELD_ROWS = 5;
const DOT = 8;
const DOT_GAP = 6;

const KIND_SEED: Record<EmailKind, number> = {
  account: 3,
  code: 7,
  security: 11,
};

function mix(a: string, b: string, t: number): string {
  const channel = (hex: string, i: number) =>
    Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2]
    .map((i) =>
      Math.round(channel(a, i) * t + channel(b, i) * (1 - t))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

// NOTE: six tones per scheme, 0 and 1 neutral, 2 to 5 the kind's colour fading in.
function dotTones(kind: EmailKind) {
  const { light: l, dark: d } = EMAIL_KINDS[kind];
  return {
    light: [
      NEUTRAL_DOTS[0],
      NEUTRAL_DOTS[1],
      mix(l, light["bg-secondary"], 0.22),
      mix(l, light["bg-secondary"], 0.45),
      mix(l, light["bg-secondary"], 0.72),
      l,
    ] as string[],
    dark: [
      NEUTRAL_DOTS[2],
      NEUTRAL_DOTS[3],
      mix(d, dark["bg-primary"], 0.22),
      mix(d, dark["bg-primary"], 0.42),
      mix(d, dark["bg-primary"], 0.68),
      d,
    ] as string[],
  };
}

// NOTE: deterministic noise, so the field is not a mechanical gradient and every render of
// the same kind draws the same field.
function noise(r: number, c: number, seed: number): number {
  const x = Math.sin(r * 127.1 + c * 311.7 + seed * 74.7) * 43758.5453;
  return x - Math.floor(x);
}

// NOTE: a cluster dense at the bottom left that thins out to the right, with a few strong
// loose dots, like the pieces of the logo mark.
function dotLevel(r: number, col: number, seed: number): number {
  const c = col * (24 / DOT_FIELD_COLUMNS);
  const base =
    1.3 -
    c * 0.085 +
    (DOT_FIELD_ROWS - 1 - r) * 0.06 -
    Math.abs(r - 1.5) * 0.12;
  const v = base + (noise(r, col, seed) - 0.5) * 0.75;
  const loose = noise(r, col, seed + 5);
  if (c > 6 && c < 22 && loose > 0.94) return loose > 0.975 ? 5 : 4;
  if (c > 20) return loose > 0.8 ? 1 : 0;
  if (v > 1.05) return 5;
  if (v > 0.8) return 4;
  if (v > 0.55) return 3;
  if (v > 0.3) return 2;
  return noise(r, col, seed + 9) > 0.65 ? 1 : 0;
}

// NOTE: only table cells with bgcolor, so the field survives blocked images and classic
// Outlook, where without border-radius the dots turn into a grid of small squares.
// `cellspacing` makes the gap in every client, the Word engine included.
function dotTable(cls: string, levels: number[][], tones: string[]): string {
  const rows = levels
    .map(
      (row) =>
        `<tr>${row
          .map(
            (n) =>
              `<td class="bf-d${n}" width="${DOT}" height="${DOT}" bgcolor="${tones[n]}" style="width:${DOT}px;height:${DOT}px;border-radius:50%;font-size:0;line-height:0;">&nbsp;</td>`,
          )
          .join("")}</tr>`,
    )
    .join("\n");
  return `<table class="${cls}" role="presentation" cellpadding="0" cellspacing="${DOT_GAP}" border="0" style="margin:0 0 0 -${DOT_GAP}px;">\n${rows}\n</table>`;
}

function dotField(kind: EmailKind, tones: string[]): string {
  const seed = KIND_SEED[kind];
  const levels = Array.from({ length: DOT_FIELD_ROWS }, (_, r) =>
    Array.from({ length: DOT_FIELD_COLUMNS }, (_, c) => dotLevel(r, c, seed)),
  );
  return dotTable("bf-field", levels, tones);
}

// NOTE: the row above the footer, in place of a divider: three dots fading from the kind's
// colour, then neutral.
function dotRow(tones: string[]): string {
  const levels = [
    Array.from({ length: DOT_FIELD_COLUMNS }, (_, c) => (c < 3 ? 5 - c : 1)),
  ];
  return dotTable("bf-row", levels, tones);
}

// NOTE: a six-digit code reads as 482 913. Only codes that split evenly into threes are
// grouped; anything else is shown as given.
function groupCode(code: string): string {
  if (code.length < 6 || code.length % 3 !== 0 || /\s/.test(code)) return code;
  return code.match(/.{3}/g)?.join(" ") ?? code;
}

function renderButton(block: Extract<EmailBlock, { type: "button" }>): string {
  const url = escapeHtml(assertHttpUrl(block.url));
  const label = escapeHtml(block.label);
  const fallback = escapeHtml(
    translate(
      "email.buttonFallback",
      "If the button doesn't work, copy this link into your browser:",
    ),
  );
  const fallbackHtml = `<p class="bf-muted" style="margin:0 0 16px;font-size:13px;line-height:20px;color:${light["text-muted"]};">${fallback}<br><a href="${url}" target="_blank" rel="noopener" class="bf-link" style="color:${light.accent};text-decoration:underline;word-break:break-all;">${url}</a></p>`;
  // NOTE: a table-cell button, the column's width up to 360px, centered (#1168). Outlook for
  // Windows ignores max-width and makes only an <a>'s text clickable, so it gets its own button
  // inside an MSO conditional: a VML rounded rectangle whose whole shape carries the href. Every
  // other client sees the HTML button in the `!mso` branch, so each renders exactly one.
  return `<!--[if mso]><table role="presentation" align="center" width="${BUTTON_MAX_WIDTH}" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:16px 0 32px;"><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${url}" style="height:${BUTTON_HEIGHT}px;v-text-anchor:middle;width:${BUTTON_MAX_WIDTH}px;" arcsize="${BUTTON_ARCSIZE}%" strokecolor="${GRAPHITE}" fillcolor="${GRAPHITE}"><w:anchorlock/><center style="color:#ffffff;font-family:Arial,sans-serif;font-size:16px;line-height:20px;font-weight:600;">${label}</center></v:roundrect></td></tr></table><![endif]--><!--[if !mso]><!--><table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:${BUTTON_MAX_WIDTH}px;margin:32px auto;"><tr><td class="bf-btn" align="center" bgcolor="${GRAPHITE}" style="border-radius:${BUTTON_RADIUS}px;background:${GRAPHITE};"><a href="${url}" target="_blank" rel="noopener" style="display:block;text-align:center;padding:13px 24px;font-family:${FONT_STACK};font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:${BUTTON_RADIUS}px;">${label}</a></td></tr></table><!--<![endif]-->${fallbackHtml}`;
}

function renderBlockHtml(block: EmailBlock): string {
  switch (block.type) {
    case "heading":
      return `<h1 class="bf-text" style="margin:0 0 16px;font-family:${FONT_STACK};font-size:28px;line-height:36px;font-weight:600;letter-spacing:-0.02em;text-align:left;color:${light["text-primary"]};">${escapeHtml(block.text)}</h1>`;
    case "paragraph":
      return `<p class="bf-text-secondary" style="margin:0 0 16px;font-size:16px;line-height:26px;text-align:left;color:${light["text-secondary"]};">${escapeHtml(block.text)}</p>`;
    case "note":
      return `<p class="bf-muted" style="margin:0 0 12px;font-size:14px;line-height:22px;text-align:left;color:${light["text-muted"]};">${escapeHtml(block.text)}</p>`;
    case "code":
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 16px;"><tr><td class="bf-box" align="center" bgcolor="${light["bg-primary"]}" style="background:${light["bg-primary"]};border-radius:12px;padding:24px 16px;"><p class="bf-code" style="margin:0;font-family:${MONO_STACK};font-size:36px;line-height:44px;font-weight:700;letter-spacing:6px;color:${light["text-primary"]};">${escapeHtml(groupCode(block.text))}</p></td></tr></table>`;
    case "details":
      return `<p class="bf-text-secondary" style="margin:16px 0 4px;font-size:14px;line-height:22px;font-weight:600;text-align:left;color:${light["text-secondary"]};">${escapeHtml(block.title)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;">${block.rows.map(({ label, value }) => `<tr><td class="bf-muted" valign="top" style="padding:0 16px 0 0;font-size:14px;line-height:22px;white-space:nowrap;color:${light["text-muted"]};">${escapeHtml(label)}</td><td class="bf-text-secondary" valign="top" style="font-size:14px;line-height:22px;word-break:break-word;color:${light["text-secondary"]};">${breakableAddress(escapeHtml(value))}</td></tr>`).join("")}</table>`;
    case "link":
      return `<p class="bf-text-secondary" style="margin:0 0 16px;font-size:16px;line-height:26px;text-align:left;color:${light["text-secondary"]};">${escapeHtml(block.text)} <a href="${escapeHtml(assertHttpUrl(block.url))}" target="_blank" rel="noopener" class="bf-link" style="color:${light.accent};text-decoration:underline;">${escapeHtml(block.label)}</a></p>`;
    case "button":
      return renderButton(block);
  }
}

// NOTE: a long IPv6 address breaks between its groups on a phone, never inside one.
const breakableAddress = (html: string) =>
  html.includes(" ") ? html : html.replaceAll(":", ":<wbr>");

function renderBlockText(block: EmailBlock): string {
  switch (block.type) {
    case "heading":
    case "paragraph":
    case "note":
    case "code":
      return block.text;
    case "button":
      return `${block.label}:\n${assertHttpUrl(block.url)}`;
    case "details":
      return [
        block.title,
        ...block.rows.map(({ label, value }) => `${label}: ${value}`),
      ].join("\n");
    case "link":
      return `${block.text}\n${block.label}: ${assertHttpUrl(block.url)}`;
  }
}

function kindLabel(kind: EmailKind): string {
  switch (kind) {
    case "account":
      return translate("email.kind.account", "Account");
    case "code":
      return translate("email.kind.code", "Access code");
    case "security":
      return translate("email.kind.security", "Security alert");
  }
}

// NOTE: the one layout every transactional message renders through, so a
// derived project restyles all of its mail in one place. The HTML and the
// plain-text part are built from the SAME blocks: a text part written by hand
// next to the HTML drifts (a changed link, a dropped sentence), and the text
// part is what spam filters, screen readers on plain-text clients and the dev
// console transport actually show.
//
// The look is a letter, not a card: a white page, one column left-aligned,
// the logo, a field of dots coloured by the kind of message, an uppercase
// label, the title and the blocks, a row of dots and the footer.
export function renderEmail(content: EmailContent): RenderedEmail {
  const locale = requestLocale();
  const appName = config.appName;
  const base = assetBaseUrl();
  const kind = content.kind ?? "account";
  const kindColour = EMAIL_KINDS[kind];
  const tones = dotTones(kind);
  const label = content.label ?? kindLabel(kind);
  const body = content.blocks.map(renderBlockHtml).join("\n");
  const footer = content.footer
    ? `<p class="bf-muted" style="margin:0 0 8px;font-size:13px;line-height:20px;color:${light["text-muted"]};">${escapeHtml(content.footer)}</p>`
    : "";
  const link = content.footerLink;
  const footerLink = link
    ? `<p style="margin:0 0 8px;font-size:13px;line-height:20px;"><a href="${escapeHtml(assertHttpUrl(link.url))}" target="_blank" rel="noopener" class="bf-link" style="color:${light.accent};text-decoration:underline;">${escapeHtml(link.label)}</a></p>`
    : "";
  const darkDots = tones.dark
    .map((colour, i) => `  .bf-d${i} { background: ${colour} !important; }`)
    .join("\n");

  const html = `<!doctype html>
<html lang="${escapeHtml(locale)}" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(content.subject)}</title>
<!--[if mso]><style>table, td, p, h1, a, span { font-family: Arial, Helvetica, sans-serif !important; }</style><![endif]-->
<style>
body { margin: 0; padding: 0; -webkit-text-size-adjust: 100%; }
@media (prefers-color-scheme: dark) {
  .bf-page { background: ${dark["bg-primary"]} !important; }
  .bf-text { color: ${dark["text-primary"]} !important; }
  .bf-text-secondary { color: ${dark["text-secondary"]} !important; }
  .bf-muted { color: ${dark["text-muted"]} !important; }
  .bf-box { background: ${dark["bg-secondary"]} !important; }
  .bf-code { color: ${dark["text-primary"]} !important; }
  .bf-link { color: ${dark.accent} !important; }
  .bf-btn { background: ${INVERTED} !important; }
  .bf-btn a { color: ${GRAPHITE} !important; }
  .bf-kind { color: ${kindColour.dark} !important; }
${darkDots}
  .bf-logo-light { display: none !important; }
  .bf-logo-dark { display: block !important; max-height: none !important; overflow: visible !important; }
}
</style>
</head>
<body class="bf-page" style="margin:0;padding:0;background:${light["bg-secondary"]};">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(content.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="bf-page" bgcolor="${light["bg-secondary"]}" style="background:${light["bg-secondary"]};">
<tr><td class="bf-outer" align="center" style="padding:40px 16px 48px;font-family:${FONT_STACK};">
<!--[if mso]><table role="presentation" align="center" width="512" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:512px;">
<tr><td style="padding:0 0 28px;">
<img src="${escapeHtml(`${base}/assets/logo-light.png`)}" width="86" height="32" alt="${escapeHtml(appName)}" class="bf-logo-light bf-text" style="display:block;border:0;height:32px;width:auto;font-size:14px;line-height:16px;font-weight:600;color:${light["text-primary"]};">
<img src="${escapeHtml(`${base}/assets/logo.png`)}" width="86" height="32" alt="${escapeHtml(appName)}" class="bf-logo-dark bf-text" style="display:none;max-height:0;overflow:hidden;mso-hide:all;border:0;height:32px;width:auto;font-size:14px;line-height:16px;font-weight:600;color:${light["text-primary"]};">
</td></tr>
<tr><td style="padding:0 0 28px;">
${dotField(kind, tones.light)}
</td></tr>
<tr><td style="padding:0 0 10px;font-family:${FONT_STACK};">
<p class="bf-text-secondary" style="margin:0;font-size:13px;line-height:18px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:${light["text-secondary"]};"><span class="bf-kind" style="color:${kindColour.light};font-size:13px;">&#9679;</span>&nbsp; ${escapeHtml(label)}</p>
</td></tr>
<tr><td style="font-family:${FONT_STACK};text-align:left;word-break:break-word;">
${body}
</td></tr>
<tr><td style="padding:20px 0 20px;">
${dotRow(tones.light)}
</td></tr>
<tr><td style="font-family:${FONT_STACK};word-break:break-word;">
${footer}${footerLink}<p class="bf-text-secondary" style="margin:0;font-size:13px;line-height:20px;font-weight:600;color:${light["text-secondary"]};">${escapeHtml(appName)}</p>
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>
`;

  const text = [
    label,
    ...content.blocks.map(renderBlockText),
    ...(content.footer ? ["--", content.footer] : ["--"]),
    ...(link ? [`${link.label}:\n${assertHttpUrl(link.url)}`] : []),
    appName,
  ].join("\n\n");

  return { subject: content.subject, html, text: `${text}\n` };
}
