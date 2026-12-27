# Unsaved-changes guard (discard confirmation)

## In short

the discard-confirmation guard — `unsavedChanges` prop vs the `useUnsavedChanges` hook, how `isDirty` should be computed, and the two browser-level guards (native unload prompt, Back-button sentinel) with the cleanup-pop gotcha that a naive "ignore the next popstate" flag reintroduces. Read when a modal or a page form holds input a user could lose.

A cross-cutting guard so a user never silently loses what they typed. Three layers, all opt-in per form:

1. **In-modal discard confirm.** A user-driven close of a dirty `<Modal>` (Esc / click outside / X / Back) opens a "Discard changes?" dialog instead of closing. A clean modal still closes instantly — no nagging.
2. **Native unload prompt.** While any guarded form is dirty, the browser's own "Leave site? Changes may not be saved." fires on refresh, tab/window close, and navigation to an external URL.
3. **Back-button trap.** A history sentinel turns the browser Back button (which never triggers the native prompt inside an SPA) into the same in-app discard confirm.
4. **In-app navigation away from a page form** (`NavGuardProvider`): a link click, the browser's Back or a guarded programmatic navigation that would leave a page with a dirty form opens the same confirm first.

Read [`modals.md`](modals.md) first: this extends the `<Modal>` controller pattern.

## Files

- **`src/client/lib/unsavedGuard.ts`** — the browser-level guards, as module-level state (the listeners must survive component unmounts and compose across several simultaneously-dirty forms). Exposes `acquireBeforeUnload()` / `pushBackBlocker()` and the React wrappers `useBeforeUnload(active)` / `useBackGuard(active, onBack)`.
- **`src/client/components/DiscardDialog.tsx`** — the confirmation. Deliberately **not** built on `<Modal>`: every `<Modal>` renders one, so a `<Modal>`-based confirm would render its own, forever. It is a thin Radix dialog that follows the same stacking rule as `<Modal>` (overlay and content both on `--z-modal`, DOM order decides), which puts it above its parent because Radix portals it to the end of `<body>` when it opens.
- **`src/client/components/Modal.tsx`** — the `unsavedChanges` prop, the `useUnsavedChanges` hook + `ModalDirtyContext`, the `requestClose` funnel, and the browser guards armed while open + dirty.
- **`src/client/components/NavGuard.tsx`** — `NavGuardProvider` (mounted once in `App.tsx`, inside the router and outside the routes) and `useConfirmLeave()`: the in-app half of a page form's guard, see below.

No backend, schema or env changes.

## Using it

Two ways for a form to report "I have unsaved changes". They are OR-ed together inside `<Modal>`, so pick whichever matches where the state lives.

### Pattern A — the `unsavedChanges` prop (state in the wrapper; the common case)

When the form's `useState` lives in the same component that renders `<Modal modal={...}>`, compute a dirty boolean and pass it:

```tsx
function FollowUpModal({ modal }: { modal: ModalController<Policy | undefined> }) {
  const [name, setName] = useState("");
  useOnModalOpen(modal, () => setName(modal.payload?.name ?? ""));
  const isDirty = name !== (modal.payload?.name ?? "");

  return (
    <Modal modal={modal} title="Follow-up" unsavedChanges={isDirty}>
      <Input value={name} onChange={(e) => setName(e.target.value)} />
    </Modal>
  );
}
```

### Pattern B — the `useUnsavedChanges` hook (state inside the body)

When the form is a distinct child that holds its own state (e.g. a shared form reused by several modals), call the hook at the top of that child. It reads the nearest `<Modal>` through context. Do **not** lift state just to use the prop.

```tsx
function CredentialForm({ mode, initialName }: Props) {
  const [name, setName] = useState(initialName ?? "");
  const [value, setValue] = useState("");
  useUnsavedChanges(name !== (initialName ?? "") || !!value);
  // ...
}
```

> **Why both?** `<Modal>` provides the dirty context *inside* its subtree. Pattern A's state lives in the wrapper, which is *outside* that subtree, so a hook there would read `null`. The prop is the bridge for that case; the hook covers body components that genuinely render inside the modal.

### Page forms (no modal)

`useUnsavedChanges(isDirty)` outside any `<Modal>` is a page form (fazer-ai/projects#29). It arms the native prompt (refresh / tab close / external navigation) and reports to `NavGuardProvider`, which, while any page form is dirty:

- **intercepts link clicks** with a capture-phase `click` listener on `document`. It runs before react-router's own handler (React listens at the root, below `document`), and a `<Link>` bails on an event that is already `defaultPrevented`, so preventing it stops both the router and the browser. Not intercepted, because they do not leave the page: a Cmd/Ctrl/Shift/Alt or middle click (another tab), a `target` other than `_self`, a `download`, another origin (a real unload, the native prompt's), the same path with another query or hash, and a task's address `/t/:id` (its panel opens over the view, which stays mounted);
- **traps Back** with the same history sentinel as a modal (`useBackGuard`, with order 0, so a modal or panel over the page always answers first);
- **asks before a programmatic navigation** that goes through `useConfirmLeave()(run)`: the user menu's Settings item and Logout do. Any other `navigate()` that leaves a page with a form should too.

Discard stands the guard down, which releases the Back trap, and only then leaves, from `afterHistorySettles` (the cleanup traversal would otherwise bury the sentinel or pop the entry just pushed). A link click is **replayed** on the same anchor rather than routed: the capture listener stopped it before anything else saw it, so the replay does whatever that link would have done, a router navigation for a `<Link>` and a native one for a link the router does not own (a markdown link to `/api/docs` or a static file), which a router `navigate()` would have sent to the catch-all. An anchor no longer in the document goes by `location.assign`. The guard stands up again once the location has moved, and it counts the page forms still mounted: each form is registered by id until it unmounts, so one that stays on screen dirty stays guarded. Keep editing leaves everything as it was.

Discard also drops the confirmed page forms' native unload prompt (`useNavGuardSuspended`), so a leave that unloads the document (Back to another site, a link the router does not own) is not asked about a second time; a form outside the guard (`pageGuard: false`) and every dirty modal keep theirs. Under a task panel the page guard protects the page's entry, the panel's `backgroundLocation`, never the task's entry it may stand up again on (Codex r3 on #162). A dirty **modal** of the page under a panel follows the same rule (fazer-ai/projects#430): `ViewRoutes` names the entry the page is drawn at (`DrawnBehindPanelContext`, the panel's `backgroundLocation`) and the modal's Back guard protects it, so a project's comments sheet with a draft typed at `/p/1#c-N` and drawn again at `/p/1#comentarios` under a panel (`history.go(-2)`) keeps its trap on the thread's entry, where closing the panel lands; keyed by the entry it was dirtied on, the next Back left the draft with no question. With no panel open the context is empty and a modal protects the entry it was dirtied on, as before. A confirmed leave that never moves the location (Back on the first entry of a tab, which has nowhere to go, or a guarded `run` that navigates nowhere) stands the guard up again after a short grace (`LEAVE_GRACE_MS`), counted from when the leave ran, never while it still waits for the cleanup traversal. A `run` that returns a promise (Logout waits for its request before it navigates to `/login`) counts as run only once that promise settles, so a slow request never stands the page up again under it (Codex r5 on #162).

A page that awaits something before it opens a confirmation of its own reads `useLeaveRequests()` (a getter of how many leaves the guard was asked for, 0 outside the provider) before the await and after it, and opens nothing when a leave was asked for in between: the deletions in the Admin look the target up before "Schedule deletion", and a section link clicked during the lookup used to get that confirmation opened over the guard's Keep editing or Discard (fazer-ai/projects#985). Keep editing then asks again on submit.

A confirmation over a page form passes `holdsBackWhileBusy` to `<ConfirmDialog>` (`holdBackWhileCloseDisabled` on `<Modal>`): while its action runs, Back is the dialog's and does nothing, like every other way out. Without it Back went past the clean dialog to the page's guard, whose Discard left the section while the request went on (the deletions' POST, which still scheduled). It is opt-in because a dialog whose action navigates would leave the trap's entry under the page it went to. A confirmation over no draft does not pass it, since the entry it pushes drops the Forward history: the deletions' cancel of a scheduled row has a dialog of its own, which passes it only while the form above holds a draft.

Where it applies today: the profile page (`SettingsProfilePage`). **`useUnsavedChanges(isDirty, { pageGuard: false })`** keeps a form outside any modal on the native prompt alone, and the board's ghost row draft uses it: a one-line title is cheap to lose, and its Back trap sat under the task panel a row opens (`/t/:id` is pushed above the page's sentinel), so Back left an edited panel without the panel's own confirmation (Codex r1 on #162).

## Computing `isDirty`

A plain boolean evaluated **every render** (never inside a conditional or another hook). The goal is no false prompts and no missed edits.

- **Create form** — dirty when at least one user-entered field differs from its default: `name.trim() !== ""`, `set.size > 0`, `enabled !== <default>`.
- **Edit form** — dirty when a field differs from the **loaded** entity. Compare against the loaded values, never against "any field non-empty", or merely opening an edit modal and closing it prompts.
- **Complex `form` object** — capture a stable serialization as the baseline exactly where the form is initialized (in the open handler, in both the create-defaults and loaded-entity branches), then `isDirty = baselineRef.current !== null && JSON.stringify(form) !== baselineRef.current`. The null guard treats an unopened modal as clean.
- **Exclude** ephemeral fields that are never saved (a "test base URL" labelled *Not stored*), pure result state (an invite link shown *after* a successful create — `isDirty` must be **false** there), and `loading` / `saving` / `error` flags.

## How close interception works

Every user-driven close already funnels through Radix's `onOpenChange(false)` — Esc, the X button and the outside click all reach it. The guard taps that single funnel:

```
requestClose():
  dirty?  → open the DiscardDialog (do not close)
  clean?  → (onCloseRequest ?? modal.close)()
```

**Discard** calls `modal.close()`, **Keep editing** just dismisses the confirmation. A programmatic `modal.close()` from the parent (after a successful save) bypasses the guard by design. While dirty, the guard takes precedence over a custom `onCloseRequest`.

**Anything the user clicks to leave has to go through the guarded close, not `modal.close()`.** Esc, the X and Back are funnelled automatically; a Cancel button is not, and wiring it to `modal.close()` drops the draft without asking, which is the one thing this whole feature exists to prevent. Two ways in, because the footer is rendered by the component that owns the modal and therefore sits outside the context its body sees:

```tsx
// footer: the guarded close arrives as an argument
<Modal modal={modal} unsavedChanges={dirty} footer={({ requestClose }) => (
  <Button variant="secondary" onClick={requestClose}>Cancel</Button>
)}>

// body: any descendant can ask for it
const requestClose = useRequestClose();
```

**A link inside a modal that goes to another page uses `useLeaveModal()`, not `useGuardedAction()`.** Both ask before a draft is dropped. `useGuardedAction` then only runs the action, which is right for an exit that stays in the modal (the task panel swapping to a linked task). `useLeaveModal` also closes the modal, because a modal that a provider keeps mounted across routes (the project sharing dialog, under `ProjectActionsProvider`) otherwise stays open over the page it just navigated to (the person card's "View tasks", fazer-ai/projects#248). A modal whose open state is the address passes `routed` (the task panel): the navigation closes it, and its own `close()` is a navigation that would race the one being made, so it is not called. Outside a modal the action just runs, and while `closeDisabled` nothing happens.

**A modal nested in another one answers for both (Codex r4 on fazer-ai/projects#291).** A `<Modal>` rendered inside another modal's body (the attachment viewer inside the task panel, a dialog the panel opens) reads the outer one's context through the React tree, portal or not. `useLeaveModal` and `useGuardedAction` called from inside it go through its own guard and then every ancestor's, nearest first: a clean viewer over a task panel with a draft asks the panel's discard question before a person card's "View tasks" leaves, and Keep editing leaves the viewer open where the user was. A nested modal that is not `routed` closes only after every ancestor agreed. `useRequestClose` is unchanged: closing the inner modal is not leaving the outer one.

## Browser guards (`unsavedGuard.ts`)

Two independent, ref-counted mechanisms:

- **`beforeunload`** — attached on the first dirty guard, removed on the last. The handler calls `preventDefault()` and sets `returnValue = ""`. This is the only place the native prompt is reachable; the browser picks its own wording.
- **Back-button trap** — each blocker protects the history entry it was registered on, keyed as the router keys it (`history.state.key`, which the sentinel copies). While at least one blocker protects the **current** entry, a single same-URL history **sentinel** is kept above it. A popstate that lands on another entry (Back from a task panel onto the page's sentinel below it, the panel's own `navigate(-1)`, Forward) arrives there and asks nothing; only popping the current entry's own sentinel is an attempt to leave it, and only that entry's blockers answer. `NavGuardProvider` reports every router navigation (`followHistoryEntry`), which the module cannot observe on its own. Before this (Codex r2 on #162), a dirty page's sentinel sat under a task panel opened over it: Back popped the task's address with nothing above it and closed the edited panel before any dialog. On Back the browser pops the sentinel (the URL does not change, so react-router's location is untouched), the handler immediately re-pushes it (so dismissing the confirmation keeps the protection) and notifies the **topmost** blocker. This is "modal as a history entry": Back closes the modal, with the confirmation, instead of navigating away. **The trap arms in the keystroke's own task** (fazer-ai/projects#440): `useUnsavedChanges` reports from a layout effect, so the state update a report makes is rendered in a synchronous lane, whose passive effects (`useBackGuard`'s push among them) React flushes at the end of that same commit, and the sentinel is on the stack before the browser can process a Back. With a passive report, the report waited for a paint and the push for another, and a Back pressed right after typing (measured in Chromium within a few milliseconds) reached the previous entry and lost the draft. `tests/client/components/guard-arms-on-keystroke.test.tsx` types outside `act`, which would flush every effect and hide the gap, and checks the sentinel with only microtasks in between.
  - **Topmost means opened last, not registered last.** Each `<Modal>` takes a `nextBackOrder()` ticket during the render that OPENS it, and hands it to the guard; Back answers the highest ticket. During the render, not from an effect: the guard reads the ticket while rendering, so an effect would assign it after the blocker already registered, and a ref assignment does not re-render to correct it. A modal that opens *already dirty* would then keep the ticket it had (`0` on a first open) and rank under one that opened earlier, which is the exact ordering this is meant to fix. Registration order is when each modal turned *dirty*, which is a different thing: an outer modal going dirty after an inner one already is would answer Back, and discarding it unmounts the inner form with the changes still in it. Open order is also the rule the rest of the stacking follows, and for the same reason it is not nesting depth (see docs/modals.md): sibling modals stack too.

> **Gotcha (the cleanup pop).** `history.back()` is **asynchronous**: `disarm()` queues a traversal to pop the leftover sentinel, and that traversal is processed after the current task. Anything that happens in between sees a sentinel that is still on the stack and a pop that has not landed yet.
>
> Detaching the listener before calling `back()` is *not* enough, and was the original bug: closing one dirty modal straight into another (or any disarm followed by a re-arm in the same tick) re-attaches the listener before the traversal runs, so the queued pop arrives looking exactly like a user Back. Measured in Chrome, the second modal's discard dialog opened on its own, with nobody pressing anything.
>
> So the listener is attached **once and kept**, and the module counts the cleanup pops it has queued. A popstate that matches a pending count is consumed silently, re-pushing the sentinel if a guard was registered again in the meantime; anything else is a real Back. The counter is safe here precisely *because* the listener never goes away: it is always consumed by the traversal that incremented it, and cannot leak into a later real Back the way an "ignore the next popstate" flag behind a detached listener would. `arm()` also skips its push when a sentinel is already in place, so a re-arm inside that window does not leave a second one behind.
>
> One traversal per sentinel, and only one. A disarm inside the window skips its `back()` when one is already pending: a second traversal for the same sentinel pops a **real** history entry instead, and measured in Chrome the app navigated itself off the current route. When the single pending traversal lands it finds no blocker protecting its entry and leaves the sentinel off, which is the same outcome the second `back()` was reaching for.
>
> One consequence worth knowing: a real Back pressed *inside* that window is indistinguishable from the cleanup pop, so it is consumed as cleanup and the sentinel is re-pushed. The guard stays armed and nothing is lost, the user just presses Back again. The alternative reading, treating it as a user Back, is the spurious-dialog bug above.
>
> All of it has regression tests, against a `history` double: happy-dom does not implement `history.state` and fires `popstate` synchronously from `back()`, so against the real one every assertion would pass no matter what the module does.

## Limitations (load-bearing — do not paper over)

- **The native prompt cannot fire for in-app (SPA) navigation.** It only fires on a true page unload, which is why the Back trap shows our *own* `DiscardDialog`. That is the best a SPA can do.
- **An entry that is guarded cannot have its address replaced through the router**: the guard is keyed by the entry, and a replaced one has a new key. A task created offline gets its number with a draft open (fazer-ai/projects#1488), so `readdressGuarded(href)` writes the address on the sentinel only, and `TaskPanelHost` replaces the entry itself once the guard is released.
- **Arming the Back trap destroys the Forward entries.** Measured in Chrome: from A go to B, press Back to A, and Forward still works; the sentinel `pushState` kills it, and pressing Forward then does nothing. This is not a bug in the implementation, it is what a history-based trap costs: it needs an entry to consume on Back, and pushing one truncates everything ahead of the current position. The entries are gone for good, so closing or saving the modal does not bring them back. The only approach that traps Back without touching history is `useBlocker`, which needs a data router (see below).
- **A close that coincides with a route navigation is not coordinated.** The guard sees blockers, not routes. If `navigate()` pushes before the last blocker is released, the sentinel is no longer the current entry, cleanup skips it (`hasSentinel()` is false) and it stays buried: a later Back lands on that same-URL entry and appears to do nothing, so the user presses Back twice. In the narrower window where the navigation pushes *after* the cleanup `back()` is queued, the traversal pops the newly pushed route instead. Both come from the same place: an async traversal and a history the guard does not own. If a flow closes a dirty modal and navigates together, release the guard first and navigate after it settles, or accept the extra Back. `afterHistorySettles(fn)` in `unsavedGuard.ts` is that "after it settles": it runs `fn` once the queued cleanup traversal has landed (right away when none is queued), and it has to be called after the guard was released, i.e. from an effect of the render that closed the modal. The task panel (`TaskPanelHost`) and a project's comments sheet (`ProjectCommentsSheet`, whose open state is the `#comentarios` or `#c-<id>` fragment), both of which keep their open state in the URL, close this way.
- **Guards asked in a chain stay released until the chain ends** (fazer-ai/projects#388). A navigation can ask more than one dirty modal that are not nested: `guardNavigation` asks the task panel, then a project's comments sheet that published its guard. Every guarded way out (`useRequestClose`, `useGuardedAction`, `useLeaveModal`, a published guard) answers a `Promise<boolean>`: `true` once its action ran, `false` on Keep editing. An action that asks the next guard returns that guard's answer, and a modal whose Discard ran such an action keeps its Back guard released until the answer arrives. So two Discards end in one navigation with no sentinel left under it, and a Keep editing further down gives the first modal its guard back.
- **`useBlocker` is unavailable** because the template uses `<BrowserRouter>`, not a data router. `NavGuardProvider` covers the gap for page forms (see Page forms above), with two edges a router-level blocker would not have: a plain `navigate()` that does not go through `useConfirmLeave()` is not intercepted, and a link is judged by its path (`window.location.pathname` against the link's), not by whether the route actually unmounts the form.

## i18n keys

In the `common` namespace: `discardChanges`, `discardChangesBody`, `discardChangesConfirm`, `keepEditing`. `DiscardDialog` references them with inline defaults, so the extractor keeps them.

## Where it is exercised

Page forms: the profile page (see Page forms above). The board's ghost row has the native prompt only.

The task panel (`/t/:id`): its body reports every draft with `useUnsavedChanges` (the title being typed, the description, the recurrence rule, a comment and a comment being edited), so Esc, the backdrop, the X and the browser Back all ask before discarding. The one exception is Esc inside the title while it is being edited: there it cancels that field's edit, putting the saved title back without asking and writing nothing (as since #37), and a second Esc then closes the panel, since nothing is left to lose. A field that saves when it loses the focus (the title, the dates) does not save on a blur INTO the discard confirmation (`blurredIntoDiscard`, fazer-ai/projects#447): the dialog takes the focus when it opens, and saving there made Discard discard nothing. Keep editing gives the focus back, and leaving the field after that saves as before. A field whose save **failed** says so in a toast, never inside the panel (fazer-ai/projects#1366, `unsavedToasts.ts`): what was not saved, why, and "Try again". It stays until the person presses it or closes it. There is one per field and task: a new failure of the field replaces it, a save of the field closes it, and nothing done on another task touches it. A title or a date is an unsaved change too: the text stays in the field, which gets the error border (fazer-ai/projects#1381), closing the toast keeps it, "Try again" sends what is in the field at that moment, leaving the field unchanged does not send it again, and closing the panel asks. Start, due and "all day" fail and are sent again each on its own. Switching "all day" sends both dates in the new form, so a date the person picked fails with it: that date is named and marked, and "all day" has a toast of its own only on a task that already had a date (with none, it is just the form of the date picked). Leaving either field unchanged sends nothing again (fazer-ai/projects#1381). A date the person did not type follows what someone else saved, also while a save is on its way. A status, a priority, a person or a label goes back to the saved value instead, with no question on closing (`useFailedPicks`): what is lost there is a click, which the toast redoes. That toast names its task and outlives the panel, and goes on signing out. A retried completion names the occurrence it was picked on, so it never completes the next date of a repeating task. The quick capture (`n`) does the same through the `unsavedChanges` prop.

## Other gotchas

- **`DiscardDialog` must not be a `<Modal>`** — infinite recursion, see above.
- **Gate the guard on `isOpen`.** The controller retains its payload across `close()` for the exit animation, so a body can still compute `isDirty === true` for a frame after closing. `guardActive = isOpen && dirty` keeps that from re-arming the prompt or flashing a stray confirmation.
- **A captured baseline beats a snapshot-on-open hook.** For a complex form, capture the baseline in the open handler itself, not in a separate effect: child effects run before the parent's `useOnModalOpen` reset, so a body-side snapshot can latch the previous session's values.

## Tests

- `tests/client/lib/unsavedGuard.test.ts` — the manager: beforeunload ref-counting (attach once, detach on the last release, idempotent release) and actually preventing the unload; the back trap arming a single sentinel, re-arming on popstate, notifying LIFO, the cleanup pop not swallowing the next Back, and a blocker answering only on its own entry (a dirty page with a task panel pushed over it).
- `tests/client/components/NavGuard.test.tsx` — a dirty page form asks before a link and Back (Keep editing stays, Discard goes), a clean one never asks, a Cmd/Ctrl/middle click is not intercepted, the native prompt follows the dirty state, the same path and a task link are not asked about, and `useConfirmLeave` asks first and keeps the page stood down until an async `run` settles. `SettingsProfilePage.test.tsx` runs the same through the real settings tabs.
- `tests/client/components/Modal.test.tsx` — a clean modal closes on Esc; a dirty one shows the confirmation instead; Keep editing keeps it open; Discard closes it; the X goes through the same funnel; the body-hook path guards too; a programmatic close bypasses it.

happy-dom delivers `window` events and `history.pushState`/`back`, so both suites run headless. Defaults render in tests (no i18next instance), so assert on the English strings. The Back trap was additionally verified in a real browser: with a dirty modal, Back opens the confirmation with the URL unchanged, Keep editing survives a second Back, and Discard closes both dialogs and cleans up the sentinel.
