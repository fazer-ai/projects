// NOTE: fazer-ai/projects#1034. The usage skill the plugin carries, for any person on any instance:
// the generic part of the team's own skill (fazer-ai-tools `projects`), with no account, vault or
// instance of ours in it. The tool names are the server's (`whoami`, `task_get`); each client puts
// its own prefix in front, so the skill names the tools bare. The instance's address is the only
// value written in, for the link to a task.
export function projectsSkill(origin: string): string {
  return `---
name: projects
description: Manage tasks and projects in fazer.ai projects (${origin}) through this plugin's MCP tools. See the day or the week, capture new tasks, complete them, ask for and answer reviews, reschedule, comment with mentions, react, tick checklist boxes, attach and download files, link tasks, restore from the trash, read notifications, add reminders and edit projects. Use for any request about tasks or projects in fazer.ai projects.
---

# Tasks in fazer.ai projects

Everything goes through this plugin's projects MCP tools. If they appear only as deferred names, load them first.

## First

1. Call \`whoami\`. It says who this credential acts as (always an agent, with the \`owner\` it works for), its scopes, \`today\` in the user's timezone and \`todayWeekday\`. Those two anchor every date and weekday in the conversation, in the agent's timezone: never use the machine's clock. For a person in another zone (see Dates), pass their IANA zone as \`tz\` to the views and searches that take one, so "today" is theirs. \`organization.agentInstructions\` holds the rules this organization wrote for agents: follow them, unless the person asks otherwise in this conversation.
2. Call \`projects_tree\` and keep the ids. The project of kind \`PERSONAL\` is the person's own.

If the tools are missing or a call fails, say so in one sentence with the fix and stop:

- **No projects tools at all**: the plugin is not enabled, or the server is not connected. In Claude Code, run \`/mcp\` and sign in to the plugin's server; in Codex, run \`codex mcp login\` with the server's name.
- **Needs authentication**: sign in again the same way; the browser opens the app and asks which agent the client acts as. A client connected by an API key instead has a missing or revoked key: the person creates one in Settings → Agents, sets it again in the terminal the client starts from, and starts the client again.
- **\`forbidden\`**: read its message. When \`whoami.scopes\` lacks the scope the tool needs (\`write\` for a write), this credential cannot do it; otherwise the server refused this action for your person (approving a review assigned to someone else, for one), and another credential would not change that.
- **\`unavailable\`**: read its message. A database briefly out of reach is transient: repeat the same call with the same \`idempotencyKey\`, a few times at most. When an attachment tool answers it, check \`attachment_limits.configured\` before repeating anything (it needs the read scope in \`whoami.scopes\`): \`false\` means attachments are off on this server, so say so and stop, since no retry turns them on, and \`true\` means the failure was transient, so repeat as above. Without read, the message tells the same: one saying attachments are not configured means off, any other is transient. Any other message that names something switched off is the same: say so and stop.

## Reading

- \`views_today\` (overdue, today, in progress, and \`awaitingReview\`), \`views_upcoming\` (\`days\`), \`views_mine\` (everything open of mine), \`views_reviews\` (\`waitingOn\`: \`me\` or \`others\`).
- \`person_tasks\` (\`handle\`, \`view\`): what someone else is doing or delivered, seen with the reader's access.
- \`tasks_search\` with the filter DSL; \`task_get\` for one task, whole; \`task_comments\`; \`changes_since\` for what changed.
- \`people_search\` turns a name into a \`handle\`. \`notifications_list\` is the person's Inbox.

Lists come compact (a description only when it is short, people by handle). Call \`task_get\` only for the task you need to read, never for every row of a list.

- **Showing the day**: what waits on the person's review (\`awaitingReview\`) comes first, since someone is stuck on each one. What they asked of others only when they ask.
- **"What did someone deliver this week"** is \`person_tasks\` with \`view: completed\`, keeping only the rows whose \`completedAt\` is on or after the start of the week in the person's timezone: \`completed\` alone is the last 7 days, which on a Monday is last week. Read \`completedAt\`, not \`doneAt\`, since a recurring task that rolled stays open.
- **Listing notifications is not reading them.** \`notifications_read\` only when the person asks, or for what was dealt with in this conversation: the Inbox is where they see what is left.

## Writing

- **Vague request, confirm first.** When the person did not say the title, project or date plainly, show what you will use and wait. A clear request goes straight through. Set a priority only when they signal urgency.
- **Idempotency on every write.** One \`idempotencyKey\` per intended operation, resent unchanged on any retry of that operation.
- **Dates.** \`today\` and \`tomorrow\` resolve on the server; any other day you turn into \`YYYY-MM-DD\` from \`today\`, which is the whole day. When the person names a time ("Friday at 3pm"), send an ISO timestamp with the offset of the zone they mean: the one they name, or else their own. \`whoami\` gives the timezone and \`today\` of the agent you act as, which can differ from the person's, so when they mean their own time and you do not already know their zone from this conversation, ask which it is before writing, and count a relative day ("tomorrow at 3pm") on that zone's calendar, not from \`whoami.today\`. When the two zones differ and you cannot tell which day it is in theirs, ask for the date itself. When the intended calendar is not yours, send an explicit \`YYYY-MM-DD\` for a whole day too, never \`today\` or \`tomorrow\`, which resolve on yours. For a task in another zone than yours, also pass that zone as \`timezone\` (an IANA name) to \`task_create\`, and pass the intended zone to \`task_recurrence_set\` for every timed recurrence, even yours, since it defaults to the task's: the offset fixes only the first instant, and a recurring time keeps its clock across daylight saving only in its own zone. For example, Friday at 3pm in São Paulo is \`2026-12-04T15:00:00-03:00\`. A bare date drops the time. Both dates of a task are whole days or both exact times. Rescheduling "to the 25th" means the 25th of the current due date's month.
- **Project.** Pick it from \`projects_tree\` and pass its id. Without one the task goes to the personal project. Ask when two projects fit; never invent one.
- **People and labels by handle and title.** \`assigneeHandles\` replaces everyone; \`addAssigneeHandles\`/\`removeAssigneeHandles\` edit the list. An unknown handle is refused and nothing is written.
- **Edit a task over what you read**: \`task_update\` takes the \`updatedAt\` you read as \`ifUpdatedAt\`; when it answers \`conflict\` with \`current\`, someone changed the task meanwhile, so redo the change over \`current\`. Only \`organization_agent_instructions_set\` takes it too.
- **Handing work back is a review, not a completion.** When a task someone else created is done, \`task_review_request\` with them as approver, with \`onApprove\` \`complete\` or \`return\` on purpose. Approve, request changes or \`task_review_nudge\` only when the person says so for that task. When changes were requested, read the comment, do the work and ask the same approver again: never complete it yourself.
- **Comment what the work produced** (links, decisions) before completing. Mention people with \`@handle\`: a bare name notifies no one. After writing, compare \`mentionedHandles\` with the handles you meant to mention (it is lowercase, and a handle inside code is not a mention): say which one did not resolve.
- **Cite a task of this organization as \`#123\` and a project as \`##12\`** in descriptions, comments and notes: the app draws each with its title. Never write an address of the app by hand there. A number belongs to its organization, so a link the person gave to another organization's task stays the link they gave. When one task comes out of another (a review that becomes a publication, an investigation that becomes a fix), also \`task_link\` them.
- **Checklists**: \`task_checklist_toggle\` flips one box; compare the state you read with the request before calling it.
- **Attachments**: \`attachment_upload_begin\` with the exact size in bytes, run the returned upload command, then \`attachment_upload_complete\`. Never paste a download link into a comment: it expires.
- **Destructive tools** (\`task_delete\`, \`task_purge\`, \`attachment_delete\`, \`project_archive\`, \`project_merge\`) need \`confirm: true\`: show what goes and whether it comes back, and send it only after the person confirms in this conversation. \`comment_delete\` asks for no \`confirm\` and has no undo: only when the person asks, showing the comment first.
- **Check the answer of every write** instead of reading again: a task write answers \`task\` (the task now, as a list row) and \`changed\` (only the task's own fields that moved: empty when none did, as for a review nudge, whose effect is the notification it sends), except task_create, which answers \`task\`, and task_delete and task_restore, which answer \`task\` with \`deleted: true\` or \`restored: true\`, any other creation \`created\`, any other write \`before\`/\`after\`. A write that assigns or mentions people also answers \`withoutAccess\`: who of them cannot see the task or project and so is not notified. Name them to the person. Say when nothing changed.

## Sessions

With this plugin installed, every call to a task links this conversation to it, so the person finds the session on the task and can reopen it. Nothing to do for that. After a compaction the plugin gives you back the tasks this session worked on, and when someone else changes a task you are working with (or a task linked to it) the plugin tells you what changed: weigh it before going on.

A linked task in \`task_get\` may carry \`news\`: what others did on it after the task you read last changed. A newer comment on the parent or the blocker can change what the task asks, so read it, and say so when it conflicts with the task.

## Output

List tasks as \`#id title (project, due)\`, grouped as the view returned them. In this conversation, a task opens at ${origin}/<slug>/t/<id>, with the \`organization.slug\` of \`whoami\`: a number belongs to its organization, so a link without the slug can open another task. Do not paste JSON into the conversation.
`;
}
