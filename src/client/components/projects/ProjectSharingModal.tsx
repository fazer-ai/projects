import {
  Lock,
  Search,
  ShieldCheck,
  UserCheck,
  UserPlus,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { PersonCard } from "@/client/components/people/PersonCard";
import { Skeleton } from "@/client/components/Skeleton";
import { SwitchField } from "@/client/components/SwitchField";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import {
  type SubmissionAttempt,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import { byKind, peopleSections, quotaByKind } from "@/client/lib/people";
import type { ProjectDetail, ProjectNode } from "@/client/lib/projects";

type PeopleResponse = Awaited<ReturnType<typeof api.api.v1.people.get>>["data"];
export type Person = Extract<
  NonNullable<PeopleResponse>,
  { data: unknown }
>["data"][number];

type AudienceResponse = Awaited<
  ReturnType<ReturnType<typeof api.api.v1.projects>["audience"]["get"]>
>["data"];
type Audience = Extract<NonNullable<AudienceResponse>, { people: unknown }>;
type AudienceSource = Audience["people"][number]["sources"][number];

export interface SharingValues {
  isPrivate: boolean;
  memberIds: string[];
}

const SEARCH_DEBOUNCE_MS = 250;
const DIRECTORY_LIMIT = 200;
const SEARCH_LIMIT = 20;
const AGENT_SEARCH_LIMIT = 8;
const SKELETON_KEYS = ["sharing-0", "sharing-1", "sharing-2"];

function personLabel(person: Person): string {
  return person.name || person.email || `@${person.handle}`;
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

// NOTE: Privacy and members in one place, because members only mean something for a project that
// is not public (they are kept when it turns public, so turning it private again restores them).
// At the root the switch is "private"; below it, a project inherits who sees its parent and the
// switch restricts it to its own people instead (fazer-ai/projects#204). Only the owner or an admin
// may change either; everyone else sees the same screen read-only, with why.
export function ProjectSharingModal({
  modal,
  parentOf,
  onSave,
}: {
  modal: ModalController<ProjectNode>;
  // NOTE: how many sub-projects inherit from this one, at any depth: a change of its privacy
  // changes who sees them too, and the switch says so at the moment it applies.
  // NOTE: the parent as this reader's tree has it, null at the root or when it is hidden from them.
  parentOf: (node: ProjectNode) => ProjectNode | null;
  onSave: (
    node: ProjectNode,
    values: SharingValues,
    attempt: SubmissionAttempt,
  ) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { user, organizationRole } = useAuth();
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  // NOTE: who sees the project now and why, from the server (fazer-ai/projects#204). Its own load
  // state: a failure here leaves the editor usable and says only that this list is missing.
  const [audience, setAudience] = useState<Audience | null>(null);
  const [audienceFailed, setAudienceFailed] = useState(false);
  const audienceTitleId = useId();
  const [loading, setLoading] = useState(true);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [isPrivate, setIsPrivate] = useState(false);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [people, setPeople] = useState<Map<string, Person>>(new Map());
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Person[]>([]);
  const [directory, setDirectory] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef(0);
  // NOTE: round 25 review (r39 review-loop). `load()` runs both for the modal's initial open and
  // for `onRetry` after a later directory page fails -- and the first page can succeed (unlocking
  // the form for editing) before a LATER page's own failure surfaces. Without this, clicking Retry
  // called `load()` again and its unconditional `setIsPrivate`/`setMemberIds` silently overwrote
  // whatever privacy/membership edit the reader made during that window. Set once the FIRST
  // successful page of a session has populated the form; a later retry within the SAME session
  // then only refreshes `detail` (ownerId, path) and the directory, never the two fields the
  // reader may have already touched.
  const loadedOnceRef = useRef(false);
  // NOTE: a search or an `add()` used to bump this SAME ref, which the directory-pagination loop
  // in `load()` also checks — so typing a query (or adding someone) while `load()` was still
  // paging past the first `DIRECTORY_LIMIT` people discarded that pagination's next answer,
  // leaving a member outside the first page mislabeled "Inactive user" for the rest of the
  // session. `sessionRef` now covers only the open/close/load lifecycle; this one is search's own
  // cancellation token (round 6 review).
  const searchSessionRef = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchBoxRef = useRef<HTMLInputElement>(null);
  const candidatesRef = useRef<HTMLDivElement>(null);
  // NOTE: fazer-ai/projects#211. The arrows walk the search box and the people to add as one list,
  // across both sections: down from the last person lands on the first agent, up from the first
  // result goes back to the search box.
  const moveThroughCandidates = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const stops = [
      searchBoxRef.current,
      ...(candidatesRef.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      ) ?? []),
    ].filter((stop): stop is HTMLInputElement | HTMLButtonElement => !!stop);
    const active = document.activeElement;
    const at = active ? (stops as readonly Element[]).indexOf(active) : -1;
    if (at === -1 || stops.length < 2) return;
    event.preventDefault();
    const next =
      event.key === "ArrowDown"
        ? Math.min(at + 1, stops.length - 1)
        : Math.max(at - 1, 0);
    stops[next]?.focus();
  };
  const node = modal.payload;

  const remember = useCallback((list: readonly Person[]) => {
    setPeople((prev) => {
      const next = new Map(prev);
      for (const person of list) next.set(person.id, person);
      return next;
    });
  }, []);

  // NOTE: the audience is optional: it loads on its own, and a refusal or a rejected request (a
  // dropped connection) only marks this list as missing, never the editor (Codex r8 on #213).
  const loadAudience = useCallback(async (id: string) => {
    const session = sessionRef.current;
    setAudience(null);
    setAudienceFailed(false);
    const seenBy = await api.api.v1
      .projects({ id })
      .audience.get()
      .catch(() => null);
    if (session !== sessionRef.current) return;
    const seen = seenBy?.data && "people" in seenBy.data ? seenBy.data : null;
    setAudience(seen);
    setAudienceFailed(seen === null);
  }, []);

  const load = useCallback(
    async (id: string) => {
      const session = sessionRef.current;
      setLoading(true);
      setFailed(false);
      void loadAudience(id);
      // NOTE: a rejected request (a dropped connection) is a failure like a refused one: without the
      // catch it escaped `load`, `loading` never cleared and the dialog sat on its skeleton with no
      // retry (Codex r8 on #213).
      const loaded = await Promise.all([
        api.api.v1.projects({ id }).get(),
        api.api.v1.people.get({ query: { limit: DIRECTORY_LIMIT } }),
      ]).catch(() => null);
      if (session !== sessionRef.current) return;
      setLoading(false);
      if (!loaded) {
        setErrorStatus(null);
        setFailed(true);
        return;
      }
      const [project, directory] = loaded;
      if (project.error || !project.data || !("path" in project.data)) {
        setErrorStatus(project.error?.status ?? null);
        setFailed(true);
        return;
      }
      setDetail(project.data);
      if (!loadedOnceRef.current) {
        setIsPrivate(project.data.isPrivate);
        setMemberIds(project.data.memberIds);
        loadedOnceRef.current = true;
      }
      // NOTE: a failed `/people` call used to fall through here silently: the project loaded fine
      // so `failed` never flipped, but with no directory every member/owner id renders as
      // "Inactive user" and the candidate list stays empty, with nothing on screen saying why or
      // offering a retry (round 6 review). Report it the same way a failed project load is.
      if (!directory.data || !("data" in directory.data)) {
        setErrorStatus(directory.error?.status ?? null);
        setFailed(true);
        return;
      }
      remember(directory.data.data);
      setDirectory(directory.data.data);
      setResults(
        quotaByKind(directory.data.data, SEARCH_LIMIT, AGENT_SEARCH_LIMIT),
      );
      // NOTE: `memberIds`/`ownerId` can name anyone with access, not just someone among the
      // first `DIRECTORY_LIMIT` active people this loaded — a member or the owner outside that
      // page rendered as "Inactive user" with no name, even though they are perfectly active,
      // leaving the owner unable to tell who they would be removing. Page through the rest of
      // the directory (there is no by-id lookup on `/people`) only far enough to resolve every
      // id this project actually names, not the whole directory.
      const needed = new Set([...project.data.memberIds, project.data.ownerId]);
      for (const person of directory.data.data) needed.delete(person.id);
      let offset = directory.data.data.length;
      let total = directory.data.total;
      while (needed.size > 0 && offset < total) {
        const more = await api.api.v1.people
          .get({ query: { limit: DIRECTORY_LIMIT, offset } })
          .catch(() => null);
        if (session !== sessionRef.current) return;
        // NOTE: a failed later page and an exhausted directory both used to `break` here, so a
        // genuine failure (a network blip, a 500) read as "no more people to find" instead of an
        // error: `failed` never flipped, the loop just stopped early, and every still-unresolved
        // member kept rendering as "Inactive user" with no error and no retry (round 7 review).
        // Report the failure the same way the first page's does; only an empty (but successful)
        // page means the directory is genuinely exhausted.
        if (!more?.data || !("data" in more.data)) {
          setErrorStatus(more?.error?.status ?? null);
          setFailed(true);
          return;
        }
        if (more.data.data.length === 0) break;
        remember(more.data.data);
        for (const person of more.data.data) needed.delete(person.id);
        offset += more.data.data.length;
        total = more.data.total;
      }
    },
    [remember, loadAudience],
  );

  // NOTE: the Idempotency-Key of the submission in flight or last failed (#128): a retry of the same
  // submission after a lost answer finds the write the server already did instead of doing it again.
  const [keys] = useState(() => new SubmissionKeys());

  useOnModalOpen(modal, () => {
    keys.reset();
    sessionRef.current += 1;
    searchSessionRef.current += 1;
    loadedOnceRef.current = false;
    setDetail(null);
    setAudience(null);
    setAudienceFailed(false);
    setQuery("");
    setResults([]);
    setBusy(false);
    if (modal.payload) load(modal.payload.id);
    return () => {
      // NOTE: closing (or opening a DIFFERENT project) only bumped `sessionRef`; a search still
      // pending from the opening that just ended checks `searchSessionRef`, which this never
      // touched, so its answer could still land after the reopen and overwrite the newly loaded
      // candidates with results for a project that isn't even open anymore. Cancel the debounce
      // too, or one that hadn't fired yet still would (round 7 review).
      sessionRef.current += 1;
      searchSessionRef.current += 1;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  });

  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    [],
  );

  // NOTE: Adding someone clears the search, so the next person is one click away instead of behind
  // a query that now matches nobody. Clearing the debounce timer only cancels a search that has not
  // fired yet; one already awaiting its response is not stopped by it, and `sessionRef` is what
  // catches that answer once it lands — bump it here too, or an in-flight search's stale results
  // still land on top of the ones this clears (round 4 review).
  const add = (person: Person) => {
    setMemberIds((prev) => [...prev, person.id]);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    searchSessionRef.current += 1;
    setQuery("");
    setResults(quotaByKind(directory, SEARCH_LIMIT, AGENT_SEARCH_LIMIT));
  };

  const search = (value: string) => {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // NOTE: bumped here, not just read: two searches can overlap (a fast keystroke starts a new
    // one while an older one is already past its debounce and awaiting the network), and only a
    // session that changes on every new search — not just on close/reopen/add — keeps the older
    // one's answer from landing after the newer query's own results (round 4 review). This is
    // `searchSessionRef`, not the `load()`/pagination one, or the same overlap bug reappears one
    // level up (round 6 review).
    const session = ++searchSessionRef.current;
    debounceRef.current = setTimeout(async () => {
      // NOTE: people and agents asked for apart, each with its own quota (fazer-ai/projects#211). A
      // rejected search keeps the candidates on screen, like a refused one.
      const q = value.trim() || undefined;
      const answers = await Promise.all([
        api.api.v1.people.get({
          query: { q, kind: "HUMAN", limit: SEARCH_LIMIT },
        }),
        api.api.v1.people.get({
          query: { q, kind: "AGENT", limit: AGENT_SEARCH_LIMIT },
        }),
      ]).catch(() => null);
      const [humans, agents] = answers ?? [null, null];
      if (
        session !== searchSessionRef.current ||
        !humans?.data ||
        !("data" in humans.data) ||
        !agents?.data ||
        !("data" in agents.data)
      ) {
        return;
      }
      const found = [...humans.data.data, ...agents.data.data];
      remember(found);
      setResults(found);
    }, SEARCH_DEBOUNCE_MS);
  };

  // NOTE: an admin of the organization edits any project's sharing (fazer-ai/projects#646); the
  // instance operator's `users.role` grants nothing inside it.
  const canEdit =
    !!detail &&
    (detail.ownerId === user?.id ||
      organizationRole === "owner" ||
      organizationRole === "admin");
  const dirty =
    !!detail &&
    (isPrivate !== detail.isPrivate ||
      !sameMembers(memberIds, detail.memberIds));
  const candidates = results.filter(
    (person) => !memberIds.includes(person.id) && person.id !== detail?.ownerId,
  );
  // NOTE: where the project sits and what it inherits are read from the detail once it arrives: the
  // node is the tree's copy from when the dialog opened, and a move or a parent's privacy change may
  // have landed since (Codex r2 on #213).
  const current = detail ?? node;
  // NOTE: `parentVisibility`, not `parentId`: a sub-project under a parent this reader cannot see
  // comes with `parentId: null` (fazer-ai/projects#264) and is still a sub-project.
  const isChild = !!current && current.parentVisibility !== null;
  const parent = current ? parentOf(current) : null;
  // NOTE: what an inheriting project gets from above, as the server read it: the parent may be
  // missing from the tree this reader has (archived, or restricted away from them).
  const inherited = current?.parentVisibility ?? "members";
  const parentName =
    parent?.title ?? t("projects.sharing.above", "the project above");
  const showMembers = isPrivate || (isChild && inherited === "members");
  const following =
    node && detail && isPrivate !== detail.isPrivate
      ? detail.inheritingBelow
      : 0;

  // NOTE: `onSave` captures `memberIds` as it is RIGHT NOW; a remove or an add clicked while this
  // await is in flight only updates the on-screen list, not what already went out. A successful
  // save then closes the modal, silently discarding that edit as if it had been saved. The
  // add/remove buttons below are disabled by `busy` for the same window this closes over (round 9
  // review).
  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!node || !detail || busy) return;
    if (!dirty) {
      modal.close();
      return;
    }
    setBusy(true);
    // NOTE: a rejected call counts as a failure (#66): without the catch it escaped this handler,
    // `busy` stayed set and `closeDisabled` shut every way out of the dialog. Busy is cleared only on
    // failure, never in a `finally`: after a success it stays set through the exit animation, when
    // Save is still clickable (docs/modals.md). The caller reports what went wrong.
    const values = { isPrivate, memberIds };
    const attempt = keys.for(JSON.stringify([node.id, values]));
    const ok = await onSave(node, values, attempt).catch(() => false);
    if (ok) modal.close();
    else setBusy(false);
  }

  const renderPerson = (id: string) => {
    const person = people.get(id);
    const isOwner = id === detail?.ownerId;
    return (
      <li
        key={id}
        className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm"
      >
        {person ? (
          <span className="min-w-0 flex-1">
            <PersonCard person={person} className="gap-2 text-text-primary">
              <PersonAvatar
                name={person.name}
                handle={person.handle}
                kind={person.kind}
                avatarUrl={person.avatarUrl}
                owner={person.owner}
              />
              <span className="min-w-0 truncate">
                {personLabel(person)}
                <span className="ml-2 text-xs text-text-muted">
                  {`@${person.handle}`}
                </span>
              </span>
            </PersonCard>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-text-primary">
            {t("projects.sharing.unknownPerson", "Inactive user")}
          </span>
        )}
        {isOwner ? (
          <Badge variant="secondary">
            {t("projects.sharing.owner", "Owner")}
          </Badge>
        ) : (
          canEdit && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setMemberIds((prev) => prev.filter((other) => other !== id))
              }
              aria-label={t("projects.sharing.remove", "Remove {{name}}", {
                name: person ? personLabel(person) : id,
              })}
              className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
          )
        )}
      </li>
    );
  };

  const sourceLabel = (source: AudienceSource): string => {
    switch (source.via) {
      case "owner":
        return t("projects.sharing.via.owner", "Owner");
      case "member":
        return t("projects.sharing.via.member", "Member");
      case "ancestorOwner":
        return source.title
          ? t("projects.sharing.via.ancestorOwner", "Owner of {{project}}", {
              project: source.title,
            })
          : t(
              "projects.sharing.via.hiddenAncestorOwner",
              "Owner of a project above",
            );
      case "ancestorMember":
        return source.title
          ? t("projects.sharing.via.ancestorMember", "Member of {{project}}", {
              project: source.title,
            })
          : t(
              "projects.sharing.via.hiddenAncestorMember",
              "Member of a project above",
            );
    }
  };

  // NOTE: the owner first, then the other people, then the agents (fazer-ai/projects#211). An id
  // not resolved yet counts as a person, so it never jumps sections once it resolves as one.
  const kindOf = (id: string) => ({ kind: people.get(id)?.kind ?? "HUMAN" });
  const memberList = (
    detail?.ownerId
      ? [detail.ownerId, ...memberIds.filter((id) => id !== detail.ownerId)]
      : memberIds
  )
    .map((id, index) => ({ id, index, ...kindOf(id) }))
    .sort((a, b) => byKind(a, b) || a.index - b.index);
  const sectionTitle = (kind: Person["kind"]) =>
    kind === "AGENT"
      ? t("people.sections.agents", "Agents")
      : t("people.sections.people", "People");

  return (
    <Modal
      modal={modal}
      size="md"
      title={t("projects.sharing.title", "Privacy and members")}
      description={node?.title}
      closeDisabled={busy}
      unsavedChanges={dirty && !busy}
      footer={({ requestClose }) =>
        canEdit ? (
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => requestClose()}
              disabled={busy}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button type="submit" form="project-sharing" loading={busy}>
              {t("projects.sharing.save", "Save")}
            </Button>
          </div>
        ) : (
          <div className="flex justify-end">
            <Button variant="secondary" onClick={() => requestClose()}>
              {t("common.close", "Close")}
            </Button>
          </div>
        )
      }
    >
      <DataBoundary
        // NOTE: fazer-ai/projects#612. The editor's skeleton stays until the audience settled too
        // (answered or failed; a failure still only marks that list as missing). Showing the
        // editor first and the list a frame or more later changed the dialog's height twice: it
        // slid to the center of the editor without the list, then back to the center of the
        // editor with it, each edge turning back once (measured in Chromium at 8x CPU throttling:
        // 1 run in 10). A failed load shows its error at once: the audience does not change it.
        loading={loading || (!failed && audience === null && !audienceFailed)}
        error={failed}
        errorStatus={errorStatus}
        errorLabel={t(
          "projects.sharing.loadError",
          "Could not load this project's members.",
        )}
        onRetry={() => node && load(node.id)}
        skeleton={
          <div className="flex flex-col gap-3">
            {SKELETON_KEYS.map((key) => (
              <Skeleton key={key} className="h-8 w-full" />
            ))}
          </div>
        }
      >
        <form
          id="project-sharing"
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
        >
          {!canEdit && (
            <p className="rounded-lg bg-bg-tertiary px-3 py-2 text-sm text-text-secondary">
              {t(
                "projects.sharing.readOnly",
                "Only the project owner or an admin can change who sees it.",
              )}
            </p>
          )}
          <div className="flex flex-col gap-1">
            <SwitchField
              checked={isPrivate}
              onCheckedChange={setIsPrivate}
              disabled={!canEdit || busy}
              label={
                isChild
                  ? t(
                      "projects.sharing.restricted",
                      "Restrict to the people of this project",
                    )
                  : t("projects.sharing.private", "Private project")
              }
            />
            <p className="text-xs text-text-muted">
              {isChild
                ? isPrivate
                  ? t(
                      "projects.sharing.restrictedHelp",
                      "Only the owner, the members below and admins can see it, even people who see the project above.",
                    )
                  : inherited === "public"
                    ? t(
                        "projects.sharing.inheritsPublicHelp",
                        "It inherits who sees it from {{parent}}: everyone in the workspace.",
                        { parent: parentName },
                      )
                    : t(
                        "projects.sharing.inheritsMembersHelp",
                        "It inherits who sees it from {{parent}}: its people, plus the members below.",
                        { parent: parentName },
                      )
                : isPrivate
                  ? t(
                      "projects.sharing.privateHelp",
                      "Only the owner, the members below and admins can see it.",
                    )
                  : t(
                      "projects.sharing.publicHelp",
                      "Everyone in the workspace can see it.",
                    )}
            </p>
            {following > 0 && (
              <p className="flex items-start gap-1.5 text-xs text-warning">
                <Lock aria-hidden="true" className="mt-0.5 h-3 w-3 shrink-0" />
                {t(
                  "projects.sharing.inheritingChildren",
                  "{{count}} sub-projects inherit from this one and change with it.",
                  { count: following },
                )}
              </p>
            )}
          </div>

          <section
            aria-labelledby={audienceTitleId}
            className="flex flex-col gap-2"
          >
            <h3
              id={audienceTitleId}
              className="text-sm font-medium text-text-secondary"
            >
              {t("projects.sharing.audience", "Who can see it now")}
            </h3>
            {audienceFailed ? (
              <p className="text-sm text-text-muted">
                {t(
                  "projects.sharing.audienceError",
                  "Could not load who can see this project.",
                )}
              </p>
            ) : (
              audience && (
                <ul className="flex flex-col gap-1 text-sm">
                  {audience.everyone && (
                    <li className="text-text-primary">
                      {t(
                        "projects.sharing.audienceEveryone",
                        "Everyone in the workspace (public)",
                      )}
                    </li>
                  )}
                  {audience.people.map((person) => (
                    <li
                      key={person.id}
                      className="flex min-w-0 flex-wrap items-baseline gap-x-2"
                    >
                      <PersonCard
                        person={person}
                        className="min-w-0 text-text-primary"
                      >
                        <span className="min-w-0 truncate">
                          {person.name || `@${person.handle}`}
                        </span>
                      </PersonCard>
                      <span className="text-xs text-text-muted">
                        {person.sources.map(sourceLabel).join(", ")}
                      </span>
                    </li>
                  ))}
                  {audience.admins && (
                    <li className="flex items-center gap-1.5 text-xs text-text-muted">
                      <ShieldCheck
                        aria-hidden="true"
                        className="h-3 w-3 shrink-0"
                      />
                      {t(
                        "projects.sharing.audienceAdmins",
                        "Admins can always see it.",
                      )}
                    </li>
                  )}
                </ul>
              )
            )}
          </section>

          {showMembers && (
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium text-text-secondary">
                {t("projects.sharing.members", "Members")}
              </h3>
              <div className="flex flex-col rounded-lg border border-border p-1">
                {peopleSections(memberList).map((section) => (
                  <div key={section.kind} className="flex flex-col">
                    <h4 className="px-2 pt-1.5 pb-0.5 text-2xs font-medium tracking-wide text-text-muted uppercase">
                      {sectionTitle(section.kind)}
                    </h4>
                    <ul
                      aria-label={sectionTitle(section.kind)}
                      className="flex flex-col"
                    >
                      {section.people.map(({ id }) => renderPerson(id))}
                    </ul>
                  </div>
                ))}
              </div>
              {canEdit && (
                <div className="flex flex-col gap-2">
                  <div className="relative">
                    <Search
                      aria-hidden="true"
                      className="absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-text-muted"
                    />
                    <input
                      ref={searchBoxRef}
                      type="search"
                      value={query}
                      onChange={(event) => search(event.target.value)}
                      onKeyDown={moveThroughCandidates}
                      placeholder={t(
                        "projects.sharing.search",
                        "Add someone by name, email or @handle",
                      )}
                      aria-label={t(
                        "projects.sharing.search",
                        "Add someone by name, email or @handle",
                      )}
                      className="w-full rounded-lg border border-border bg-bg-tertiary py-2 pr-4 pl-10 text-sm text-text-primary placeholder-text-placeholder focus:border-border-focus focus:outline-none"
                    />
                  </div>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: the arrow keys bubble up from the buttons inside; the container itself is never focused */}
                  <div
                    ref={candidatesRef}
                    onKeyDown={moveThroughCandidates}
                    className="flex max-h-48 flex-col overflow-y-auto"
                  >
                    {peopleSections(candidates).map((section) => (
                      <div key={section.kind} className="flex flex-col">
                        <h4 className="px-2 pt-1.5 pb-0.5 text-2xs font-medium tracking-wide text-text-muted uppercase">
                          {sectionTitle(section.kind)}
                        </h4>
                        <ul
                          aria-label={t(
                            "projects.sharing.candidatesOf",
                            "{{section}} to add",
                            { section: sectionTitle(section.kind) },
                          )}
                          className="flex flex-col"
                        >
                          {section.people.map((person) => (
                            <li key={person.id}>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => add(person)}
                                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <UserPlus
                                  aria-hidden="true"
                                  className="h-4 w-4 shrink-0"
                                />
                                <span className="min-w-0 flex-1 truncate">
                                  {t("projects.sharing.add", "Add {{name}}", {
                                    name: personLabel(person),
                                  })}
                                </span>
                                <span className="text-xs text-text-muted">
                                  {`@${person.handle}`}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                    {candidates.length === 0 && (
                      <EmptyState
                        inline
                        icon={query.trim() ? Search : UserCheck}
                        title={
                          query.trim()
                            ? t(
                                "projects.sharing.noMatch",
                                "Nobody else matches this search",
                              )
                            : t(
                                "projects.sharing.everyone",
                                "Everyone is already a member",
                              )
                        }
                        // NOTE: 6px plus the circle's own 6px puts the glyph under the search field's.
                        className="px-1.5 py-2"
                      />
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
        </form>
      </DataBoundary>
    </Modal>
  );
}
