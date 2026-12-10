// NOTE: fazer-ai/projects#108. An absolutely placed element is placed against its nearest
// positioned ancestor, and a scroller or a clipping box that is not positioned does not contain it:
// it lands in the scroll area of whatever is positioned further out. Every `sr-only` label of a
// task row landed on the page that way, past the bottom of the viewport, and the document scrolled.
// happy-dom has no layout, so this reads the Tailwind classes: from each absolutely placed element
// up, a positioning class must come before (or on) the first overflow class.
const POSITIONED = new Set(["relative", "absolute", "fixed", "sticky"]);
const ABSOLUTE = new Set(["absolute", "sr-only"]);
const OVERFLOW =
  /^(overflow(-[xy])?-(hidden|auto|scroll|clip)|truncate|line-clamp-\d+)$/;

const baseTokens = (element: Element) =>
  (element.getAttribute("class") ?? "")
    .split(/\s+/)
    .filter((token) => token !== "" && !token.includes(":"));

// NOTE: each absolutely placed element under `root` whose first clipping or scrolling ancestor is
// not positioned, named by that ancestor's classes.
export function leakedAbsolutes(root: Element): string[] {
  const leaks: string[] = [];
  for (const element of root.querySelectorAll("*")) {
    if (!baseTokens(element).some((token) => ABSOLUTE.has(token))) continue;
    for (let node = element.parentElement; node; node = node.parentElement) {
      const tokens = baseTokens(node);
      if (tokens.some((token) => POSITIONED.has(token))) break;
      if (tokens.some((token) => OVERFLOW.test(token))) {
        leaks.push(`${node.tagName.toLowerCase()}.${tokens.join(".")}`);
        break;
      }
    }
  }
  return leaks;
}
