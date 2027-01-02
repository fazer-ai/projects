# Outgoing webhooks

## In short

A person registers an address and the events it wants, and each one is POSTed there (fazer-ai/projects#684). **A webhook belongs to a person in one organization and never tells more than that person can read at the moment of each attempt**, an agent's included. The list of events (`src/shared/webhooks.ts`) is closed: a new activity action goes into `WEBHOOK_EVENTS` or `ACTIONS_WITHOUT_WEBHOOK`, or `tests/shared/webhooks.test.ts` fails. **Deliveries never run inside the job round**, so a slow receiver holds nothing else. Every address goes through `src/api/lib/outbound-url.ts`, when it is saved and again at every attempt. The secret is never answered through MCP. Every edition has webhooks. Read before touching the dispatcher, an activity action or anything that calls an address a user typed.

## Whose it is

- **A person's, in one organization**, 10 at most (`WEBHOOKS_PER_PERSON`), the ones their agents created included. Nobody else sees it: another person's is a 404, an admin's request too.
- **One an agent created** (an API key or an app connection, with the `write` and `read` scopes) is held by that credential. When the key is revoked or expires, the connection is removed or expires, or the agent is deactivated, it stops, and `stopped` says which of these happened (`api_key_ended`, `connection_ended`, `agent_deactivated`). Turning it on gives it to whoever does: the person from then on, or the agent of the request.
- **A connection ends** when it is removed and when it expires: seven days after it was made with `admin`, and after the time a connection lives without being used in any other case ([`mcp.md`](mcp.md)). What counts is its refresh token for the resource the webhook was made through (`connectionScopes`), never the approval, which outlives it. That a webhook stopped is never written on it, so the same app connected again with the same agent starts it again.
- **An agent that changes the address, or replaces the secret, takes the webhook** (and needs `read`), unless it already holds it. One that had stopped stays off. What the person, or another credential, may read never goes to an address this one chose.
- The project of the filter keeps its id when whoever reads can no longer see it, and loses its title.
- The owner of an address who proves it on an account whose password came from an invite's link ([`auth.md`](auth.md)) starts with no webhooks, as with no keys: whoever held the link may have made them. A creation already running then, which waits for the name of its address, reads the session and the membership again in its transaction (`holdIssuingSession`) and is a 401.
- Leaving the organization or deleting the account deletes the webhooks, and so does the organization's deletion ([`deletion.md`](deletion.md)).
- A suspended organization, or one being deleted, sends nothing. What was already due goes out if it is reactivated. What happens meanwhile is not queued.
- Webhooks are not in an export: the address and the secret belong to an integration, not to the organization's work.

## What is sent

`POST`, `content-type: application/json`, with the headers of [Standard Webhooks](https://www.standardwebhooks.com/), so any of its libraries verifies it:

| Header | Value |
| --- | --- |
| `webhook-id` | the event's id at this webhook (`evt_…`), the same in every attempt: what a receiver drops repeats by |
| `webhook-timestamp` | when this attempt was made, in seconds |
| `webhook-signature` | `v1,` and the base64 HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed by the bytes the secret carries in base64 after `whsec_` |

```json
{
  "version": 1,
  "id": "evt_26fb2429778c40dab19d51368053a34c",
  "type": "task.completed",
  "occurredAt": "2027-01-02T02:01:38.291Z",
  "organization": { "slug": "acme", "name": "Acme" },
  "entity": { "type": "TASK", "id": "1", "url": "https://projects.example.com/acme/t/1", "title": "Trocar o banner", "assignees": [{ "id": "4", "handle": "ana" }] },
  "data": { "id": "3", "at": "2027-01-02T02:01:38.291Z", "action": "task.completed", "...": "..." }
}
```

- `data` is the row `GET /v1/changes` gives that person ([`api.md`](api.md)), redacted the same way.
- `entity` is what it is about as it was when the body was written. A redacted change keeps only the type, the id and the address. `task.assigned` and `task.unassigned` add `person`, the one they name.
- The body is written at the first attempt the person may see and not rebuilt: a retry or a resend says the same thing under the same id. Two things take it back. Someone who left the audience meanwhile gets no body written while they were in it (`not_visible`), even when `/changes` still tells them, redacted, that it happened. A part of it they lost sight of, such as the project a task came from, goes as `/changes` gives it now. And an erased account takes the bodies that may name it, which are written again from what is left if the delivery is tried once more.
- With a project, only what happens in it and under it, as the tree was when it happened (`inProject` walks back through the `task.moved` and `project.moved` activities written since). Something that moved counts for where it left too. A project merged into another gives it its tasks, so the filter follows, and the answer names the project it is now.
- The manual order is no event: a project placed elsewhere in the same list is a `project.moved` in `/changes` and is not queued.
- An import makes no event, as it makes no activity per row.

## Sending

1. The notification dispatcher ([`notifications.md`](notifications.md)) writes one `webhook_deliveries` row per webhook that asked for the action, in the transaction that dispatches the activity (`queueWebhookDeliveries`). The pair webhook and activity is unique, so a dispatch done twice queues once. A webhook being deleted at that moment is skipped, or its foreign key would fail the notifications of the whole batch. Anything that locks a webhook to change it uses `FOR NO KEY UPDATE`, which does not skip it.
2. The job `webhooks_send` runs every second, leases each webhook that has something due and starts a lane for it, outside the job round. There are 32 lanes per process.
3. A lane sends one delivery at a time, oldest due first. Before each attempt it reads again the webhook, its credential, the person's role and the change as that person reads it now. What was never sent and cannot be seen is deleted without a trace; what had been tried ends as `failed` with `not_visible`.

A 2xx within 10 seconds is a delivery. Anything else is tried again after 30 s, 2 min, 10 min, 30 min, 2 h, 6 h and 12 h (up to a tenth more), 8 attempts in all, and then it is `failed`. A redirect is a failure, never followed. Order is not promised: a later event goes out while an earlier one waits for its next attempt, so a receiver orders by `occurredAt`.

Delivery is at least once. A process that dies between the receiver's answer and its own write leaves the lease to expire (a minute), and the attempt is made again under the same `webhook-id`.

**Sending again by hand** takes a `failed` delivery back to the queue with a whole set of attempts. **A test** (`webhook.test`) is sent once while the person waits, whether or not the webhook is on. **Turning it off** drops what had not been sent.

The history keeps each delivery and its attempts (status or what went wrong, and how long it took) for 30 days, and `webhooks_purge` deletes the older ones once a day. The receiver's answer is never read or kept: it could carry anything.

## Addresses

`src/api/lib/outbound-url.ts` decides where the server may connect, since the address is typed by any member:

- `https` only in production, no user or password in the address, and every address the name resolves to has to be public. Loopback, private, link-local and the other reserved ranges are refused, IPv4 written inside IPv6 included.
- The check is made when the address is saved and again at each attempt, and the connection goes to the address that was checked, not to a second resolution of the name.
- `WEBHOOK_ALLOWED_HOSTS` names the exceptions of a self-hosted instance that sends to its own network: hosts separated by commas, with the port when it is not the default one (`n8n.lan, 10.0.0.5:5678`). A listed host may be private and may use `http`. Leave it empty in the Cloud.

## The secret

`whsec_` and 32 random bytes, encrypted at rest (`encryptJson`). REST answers it when the webhook is created and when it is replaced (`POST /webhooks/:id/secret`), and `GET /webhooks/:id/secret` shows it only to a web session. No MCP tool answers it: what a model reads stays in a conversation. A replaced secret signs every attempt from then on, the retries of earlier events included, and the old one has no grace period.

## Where

| REST, under `/api/v1` | Scope | MCP |
| --- | --- | --- |
| `GET /webhooks` | read | `webhooks_list` |
| `POST /webhooks` | write | `webhook_create` |
| `PATCH /webhooks/:id` | write | `webhook_update` |
| `DELETE /webhooks/:id` | write | `webhook_delete` |
| `GET /webhooks/:id/secret` | web session | none |
| `POST /webhooks/:id/secret` | write | `webhook_secret_replace`, which does not answer it |
| `POST /webhooks/:id/test` | write | `webhook_test` |
| `GET /webhooks/:id/deliveries?limit=&offset=` | read | `webhook_deliveries` |
| `POST /webhooks/:id/deliveries/:deliveryId/redeliver` | write | `webhook_redeliver` |

A refusal carries `code`: 409 `webhook_limit`, `webhook_off`, `webhook_stopped` and `webhook_not_failed`, 422 `webhook_url_*` and `webhook_project`.

The screen is Settings → Webhooks: the list, and a page per webhook with its secret and its deliveries.
