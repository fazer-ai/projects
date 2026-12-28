# Settings navigation: one pattern for every screen with sections

## In short

Every screen split into sections with a route each (Settings, the Admin, and any later screen like them) navigates the same way since fazer-ai/projects#1112, with no tabs on top: `SectionsLayout` in `src/client/components/SectionNav.tsx`, ported from the template (fazer-ai/fullstack-master#781). Where the screen's own area is 48rem wide or more, a sticky column of the sections in named groups sits beside the content, the active one on a background, and the root opens the first section. Below 48rem the root is the list of sections in cards, one per group, and a section opens alone under "← <screen>" with its name as the title. Read before adding a section, a group or a new screen with sections.

Gabriel approved the pattern on 07/12/2026 for every such screen. The references it was compared with (GitHub's Primer, Linear, Vercel, Notion) and the prototype's prints are in fazer-ai/fullstack-master#781.

## When a screen uses it

- **More than one section, each with a route of its own** (`/settings/<id>`, `/admin/<id>`, `/admin/<group>/<id>`), so a section is linkable, survives a reload and comes back with the browser's Back. A screen with one area has no navigation.
- **Sections split areas that are unrelated.** In-page `<Tabs>` only hold two to five parallel views of the same content that the person switches between (the users' All and Waiting for verification), never a screen's sections.
- **Every section keeps its route.** Moving an option to another section keeps the old link working: the old route still answers, or redirects to the new one. The Admin's users moved from `/admin` to `/admin/users` when the root became the list of sections, and `/admin` with a query (`/admin?status=pending`) still opens them on any width.

## The layout

- **One breakpoint**, 48rem of the screen's own width (`SECTIONS_WIDE_MIN_REM`), measured by a `ResizeObserver` on the layout's box (`data-sections`), never the window. The app's sidebar takes its share, so a wide desktop and a laptop with the sidebar open are wide, and a tablet in portrait with the sidebar open (820 px) and a phone are narrow. In rem, so it follows the root font size. Until the first measure neither layout renders, so neither flashes before the other.
- **Wide:** the column (`w-52`, sticky at the top of the scroll area and first in it, so it never moves while the section scrolls, no taller than the scroll area's room, with its own scroll) with the group names over their items, the active item on `bg-bg-hover` with `aria-current="page"`, and the content beside it (`data-section-body`): a reading column of `max-w-3xl`, or the whole width left with `fullContent`, which the Admin's tables take. The root reached on a wide screen redirects to the first section, as part of the navigation that reached it. A list already shown stays the list when the window widens, and a root drawn behind a task panel waits for the panel to close: a redirect then would be a navigation nobody made, replacing the entry a draft's guard or the panel protects.
- **Narrow:** the root is the list, a card per group where each row has the icon, the whole label, its marks and a chevron, and no section is open. A section opens alone: `SectionDetailHeading` puts the way back to the root ("← Configurações", "← Painel Administrativo") over the section's name, which is the page's `h1`. No tabs, no grid of tabs, no select, no row of icons.
- **The header is the screen's.** `header` receives `{ wide, detail }`, so the screen shows its own title (and the Admin its line about the self-hosted guide) at the root and in the wide layout, where it heads the content beside the column, and the detail heading in place of it when a narrow screen opens a section.
- **The active item** is the one whose route is the longest prefix of the address (`activeSection`), so Report destinations (`/admin/bug-reports/destinations`) wins over Reported problems (`/admin/bug-reports`). The address is compared as the router matched it (`sectionPath`, which is `routeMatchPath`): escapes decoded, no trailing slash, any letter case.
- **Scroll and focus.** A new section, or the list again, opens at the top of the scroll area. On a narrow screen the focus goes where the person arrived: the section's title, or, back on the list, the link of the section they left, found by its route (`data-section-to`), since the href carries the organization's slug and maybe a query.
- **An item may link past its route** (`href`): the users' item opens their pending tab while an account waits for verification (fazer-ai/projects#1032), and stays matched by its route.

## Groups

- **Named when there are two or more.** A screen with one group shows no group name in either layout. `SectionsLayout` drops it on its own, so a screen whose groups thin out (a switch turned off) never shows a lone title.
- **Grouped by what the person comes to do**, in the order they reach for it, with the first section of the first group being the one the root opens on a wide screen. Settings: Account (Profile, Security), Preferences (Preferences, Notifications), Organization (Organization, Usage, Export and import) and Tools (Agents, Reports, About). Admin: Accounts (Users, Organizations, Agents and keys), Reported problems (Reported problems, Report destinations) and Instance (MCP clients, Limits, Scheduled deletions, Community Pro in the Cloud).
- **The focus never falls to the document** (fazer-ai/projects#1301). A section picked from a list still shown on a window that widened leaves it on the section's link in the column, and going back from a section with no link in the list leaves it on the screen's title, which carries `data-sections-title` and `tabIndex={-1}`.
- **A section that is off drops out of its group** (the reports with `BUG_REPORTS_ENABLED=false`, Agents and keys for a member of the organization), and a group left empty drops out. The screen filters before it builds the groups, in its `*_GROUPS` and `*_SECTIONS` lists, with the labels' magic comments above them ([`docs/i18n.md`](i18n.md)).

## Marks

A count (`count`, with `countLabel` for a screen reader, which hears the words once and never the bare digits: the Admin's reports still in New, the accounts waiting for verification) or the update dot (`dot`, Settings' Reports) sits beside the label in both layouts, inside the section's own link.

## Content that depends on the width

The content beside the column is narrower than the window suggests, so a section that switches its own layout by width reads its own box, never the viewport. The Admin's users are the example: the table needs 180 spacing steps (720 px compact, 864 px comfortable), so it shows from 54rem of its card (`@container/users`), and below that the card lists the users, each with both of the table's dates under their columns' names. A laptop at 1366 px beside the column gets the list and 1920 px gets the table, with no card scrolling sideways. The agents and keys do the same from 55rem of their card. The organizations do the same below 48rem, and a problem report stacks below 44rem of the list (fazer-ai/projects#1301).

## Tests

- `tests/client/components/SectionNav.test.tsx` pins the component: the breakpoint, the active item, the lone group with no name, both layouts, the scroll and the focus. happy-dom reports every width as 0, so `setSectionsWidth` (`tests/utils/sections-width.ts`) gives the elements 1024 px for the wide layout or 390 px for the narrow one, and puts the real property back.
- `SettingsLayout.test.tsx` and `AdminLayout.test.tsx` pin each screen's groups, order, marks and switches, and the Admin's old addresses.
- The layout check ([`docs/testing.md`](testing.md)) sweeps `/settings` and `/admin` with every other page, and one test opens both roots and sections at 1920x1080 and 1366x768 with the sidebar open, 820x1180 with it open and 390x844 and 320 px, in both languages and densities, asserting the column beside the content (and, in another test, at one height from the first pixel scrolled to the end of a long section), the list or the lone section, the title, the way back, no tabs on top, no table past its card and no text past its box.
