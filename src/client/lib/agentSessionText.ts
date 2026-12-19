// NOTE: fazer-ai/projects#1033 and #1237. How a session is named on screen, shared by the task
// panel's list and the task row's shortcut, which must not load the panel's code to say it.

const CLIENT_NAMES = new Map([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
]);

// NOTE: a Map, so a client named `constructor` is its own name, not an inherited property.
export function clientName(client: string): string {
  return CLIENT_NAMES.get(client) ?? client;
}

// NOTE: "5 min ago", "3 h ago", "2 days ago" in the page's language; `narrow` is the row's shortest
// form ("3h ago"), where the strip has little room.
export function relativeTime(
  iso: string,
  language: string,
  nowMs: number,
  style: Intl.RelativeTimeFormatStyle = "long",
): string {
  // NOTE: always in the past: the page's clock ticks every few seconds, and a session seen since its
  // last tick would read "in 20 seconds" (Codex r2 on #1043).
  const diff = Math.min(0, (new Date(iso).getTime() - nowMs) / 1000);
  const format = new Intl.RelativeTimeFormat(language, {
    numeric: "auto",
    style,
  });
  const abs = Math.abs(diff);
  // NOTE: the row's narrow form says "now" for the first minute: a count of seconds on a chip moves
  // on every tick of the page's clock and tells nothing a person acts on.
  if (abs < 60) {
    return format.format(style === "narrow" ? 0 : Math.round(diff), "second");
  }
  if (abs < 3600) return format.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return format.format(Math.round(diff / 3600), "hour");
  return format.format(Math.round(diff / 86400), "day");
}

// NOTE: the last two folders of the directory, which is what tells two checkouts apart.
export function shortCwd(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…/${parts.slice(-2).join("/")}`;
}
