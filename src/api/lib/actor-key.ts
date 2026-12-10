import { AsyncLocalStorage } from "node:async_hooks";

// NOTE: The credential a write is being made with, for `recordActivity` to stamp on the activity:
// the API key (`actor_key_id`, fazer-ai/projects#80) or the OAuth client (`actor_oauth_client_id`,
// fazer-ai/projects#190). Carried in async context rather than threaded through every service
// signature: the write paths all run inside `withRequestIdempotency` (REST and MCP alike), which
// enters this context around the work, so every activity the work records, however deep, names the
// credential, and a new service cannot forget to pass it.
interface ActorCredential {
  keyId: bigint | null;
  oauthClientId: bigint | null;
}

const actorCredentialContext = new AsyncLocalStorage<ActorCredential>();

export function withActorCredential<T>(
  credential: Partial<ActorCredential>,
  run: () => T,
): T {
  const keyId = credential.keyId ?? null;
  const oauthClientId = credential.oauthClientId ?? null;
  return keyId === null && oauthClientId === null
    ? run()
    : actorCredentialContext.run({ keyId, oauthClientId }, run);
}

export function currentActorKeyId(): bigint | null {
  return actorCredentialContext.getStore()?.keyId ?? null;
}

export function currentActorOAuthClientId(): bigint | null {
  return actorCredentialContext.getStore()?.oauthClientId ?? null;
}
