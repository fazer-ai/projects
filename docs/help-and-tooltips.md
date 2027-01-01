# Help and tooltips: which primitive, and where the text goes

## In short

`<Tooltip>` labels, `<HelpPopover>` explains, and why the two are not interchangeable: a Radix tooltip has **no touch route in** (measured, three handlers), so `Tooltip` requires `children` and a `?` that reveals help is always a `HelpPopover`. Carries the three-outcome rule for where help text goes (inline / revealed by state / behind the `?`), why the `?` is a `<span role="button">` and not a `<button>`, and why existing tooltips must **not** be ported. Read before adding any `?`, tooltip or helper text.

Two primitives look alike and are not interchangeable: `<Tooltip>` **labels** something that is already on screen, `<HelpPopover>` **explains** something the user has to decide about. The line between them is not taste, it is a measurement.

## Why a tooltip cannot be the help affordance

A Radix tooltip cannot be opened on a touch device. Measured in `@radix-ui/react-tooltip@1.2.16`, three handlers close every route in:

- `onPointerMove` returns early on `event.pointerType === "touch"`;
- `onPointerDown` raises the flag that `onFocus` consults before opening;
- `onClick` closes.

A tap fires `pointerdown` → `focus` → `click` in that order, so the flag is already up when focus arrives. There is no combination of taps that opens it. The sidebar has a mobile drawer (`md:hidden`), so that is not a hypothetical viewport.

For a tooltip that labels a control this is a known and tolerable limitation: the label is also in `aria-label`, and the control does something when tapped. For a `?` whose only job is to reveal an explanation, it means the explanation does not exist on a phone.

That is why **`<Tooltip>` requires `children`**. It used to render its own `?` when given none, which is how a tooltip came to be used as a help affordance in the first place (`HomePage` demonstrated it, and the pattern propagated to a derived project's mobile console). The shape that cannot be opened by touch is no longer expressible.

## The two primitives

| | `<Tooltip>` | `<HelpPopover>` (built on `<Popover>`) |
| --- | --- | --- |
| job | one-line label on a control whose icon is not self-evident | long-form help: why this exists, when it applies, what it costs |
| trigger | the control itself (`children`, required) | its own `?`, a `<span role="button">` |
| opens on | hover, keyboard focus | tap, click, Enter, Space, and hover for a fine pointer |
| stays open | while hovered or focused | a hover follows the pointer away; a click **pins** it until Escape, an outside click or a second click |
| focus | never moves | never moves: the box is prose, so focus stays on the trigger and `aria-expanded` / `aria-controls` carry the state |
| content | string or JSX | string (a blank line becomes a paragraph) or JSX |
| accessible name | the content, on the trigger | `label` composes `"Show help: <label>"` and names **both** the trigger and the box (Radix names the dialog nothing on its own) |

```tsx
// A label. The control is the trigger, and it still does its own thing when tapped.
<Tooltip content={t("admin.runs", "Run log")}>
  <button type="button" aria-label={t("admin.runs", "Run log")} onClick={openRuns}>
    <ScrollText aria-hidden="true" />
  </button>
</Tooltip>

// An explanation. Pass what it is ABOUT so twelve of these on a page are not announced identically.
<HelpPopover
  content={t("settings.historyCeilingHelp", "What it is.\n\nWhat it does.\n\nThe caveat.")}
  label={t("settings.historyCeiling", "History ceiling")}
/>
```

Three details in `HelpPopover` and `Popover` cost a round each to find, and are worth not rediscovering:

- **The `?` is a `<span role="button">`, not a `<button>`.** `button` is a labelable element, so inside a `<label>` it becomes the labelled control: clicking the field's title opened the help instead of focusing the input, and the input lost its accessible name. A span with `role` and `tabIndex` is interactive content without being labelable; Enter and Space are wired by hand because a span does not emit them as clicks.
- **Do not put a `HelpPopover` inside a wrapping `<label>`.** A wrapping label forwards a click on any non-interactive descendant to the control it labels, and ARIA makes the `?` operable without making it *interactive content* in the HTML sense: measured on a field wrapping a checkbox, where clicking the `?` toggled the checkbox. The template's `<FormField>` wraps its control in a `<label>`, so a help trigger for a field goes **next to the field**, outside it, until `FormField` grows a `help` slot that renders outside the label.
- **Escape must dismiss, and the pin logic wanted to eat it.** Radix reports the trigger's click, Escape and an outside click through one `onOpenChange(false)`; only the trigger's click may pin. `Popover` tracks which one arrived; a test pins the Escape case.

Both close when their trigger stops being shown (fazer-ai/projects#1252, from fullstack-master#741 and #750), through `useTriggerShown` (`src/client/hooks/useTriggerShown.ts`). Radix places the content against the trigger's box and keeps it open when that box goes away, so a trigger taken out of the page, replaced by another element, or put under a `display: none` or a `visibility: hidden` while the pointer does not move (a row's hover actions, `hidden group-hover:flex`, when the list reorders under the pointer) left the tooltip open in the top left corner. The box is hidden on the spot (`display: none`, so Radix unmounts it without its exit animation, which would otherwise play in the corner) and the owner's state closes it, so the trigger that comes back finds it closed (a popover unpinned too). The same element with its ref set again (a child's inline ref on any render) does not close it. The tooltip's close goes through Radix (`tooltip.open`, the event every open Radix tooltip closes on), so the provider's skip-delay timer starts as on any close and the next tooltip waits its delay again. Radix keeps on a trigger that a pointer move opened the tooltip until a pointerleave, which a hidden or removed trigger never gets, so the trigger is told the pointer left, and the first hover once it is shown again opens it. An open still waiting its delay when the trigger is taken out goes with it (fazer-ai/projects#1696): fired later, it would close the tooltip another control had opened meanwhile. This complements #1005: a trigger still shown but scrolled out of view by a scroller of its own closes its popover through an `IntersectionObserver`. A component that builds its own popover from Radix's parts (the notification bell, the pickers, the person card, the quick capture's fields) imports them from `src/client/components/RadixPopover.tsx`, whose `Root`, `Trigger`, `Anchor` and `Content` carry the same watch, for a controlled popover and an uncontrolled one alike. `biome-plugins/no-raw-radix-popover.grit` refuses `@radix-ui/react-popover` anywhere else in the client but there and in `<Popover>`. `tests/client/components/TriggerGone.test.tsx` holds the cases, and `tests/lint/raw-radix-popover-rule.test.ts` the rule's.

## Where help goes: three outcomes, and a test that picks one

Length is a symptom, not the rule. A long string is a prompt to re-run this test, never the verdict.

| | outcome | the test |
| --- | --- | --- |
| 1 | **inline**, under the control (`helperText`) | *Can they act correctly without reading it?* No → inline. |
| 2 | **on the control, revealed by state** | *Can the app tell that this now applies?* Yes → the app says it, at that moment. |
| 3 | **behind the affordance** (`HelpPopover`, the `?`) | *Is it read once and then remembered?* Yes → behind the `?`. |

Outcome 1 is what no state can reveal: a format example, a cross-field dependency, a statement of the default. Outcome 3 is why the thing exists, when it applies, what it costs: a **decision**, and a decision is made once. Outcome 2 is the one that gets forgotten: a character cap belongs on a counter that appears near the limit, not in a permanent sentence, and a reserved name belongs in the refusal that names it, which reaches exactly the person who typed it.

One constraint the mechanism imposes: `<FormField>` renders `error` and `helperText` in the **same slot, exclusively**. A constraint that lives only in the helper text therefore disappears at the exact moment it is violated, replaced by the refusal that would have explained it. That is an argument for outcome 2 independent of screen space.

**The shape of an outcome-3 text**, because the `?` is not a licence for the wall of prose it just took off the page: three short paragraphs, **what it is**, **what it does**, **the caveat**, separated by blank lines in the catalogue. `Popover` splits on blank lines to render them, so no markup goes into a translation file, where a translator cannot see it and a lint rule cannot check it.

## Do not port existing tooltips

Counted in a derived project, of 43 `<Tooltip>` call sites, 27 had a trigger that acts on click (a link, a button, a switch) and 16 only labelled something. A blind port to `HelpPopover` turns the click that performs the action into the click that opens a popover: it would break 27 working controls to fix zero real problems. A tooltip labelling an icon-only control is the job a tooltip is good at, and it stays.

**The part this does not fix, stated plainly:** a tooltip that labels an *icon-only* control is still unreachable on touch, and a popover does not help there because the trigger already has its own action. How icon-only controls disclose their meaning on a phone is a real open question; the usual answers are a visible text label at the mobile breakpoint or a long-press disclosure, and neither is a primitive this template ships yet.
