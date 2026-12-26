import config from "@/config";
import { installNativeAbortSignal } from "@/tests/utils/native-abort-signal";

// NOTE: fazer-ai/projects#900. An S3-compatible bucket in this process, for what a real one cannot be
// told to do: refuse one key for good, hold an answer, or be down. It keeps names only, no bytes, and
// `config.attachments` points at it until `stop`.
export function startFakeBucket() {
  const objects = new Set<string>();
  const refused = new Set<string>();
  const held = new Map<string, Promise<unknown>>();
  const deletes: string[] = [];
  const aborted: string[] = [];
  const lists: string[] = [];
  const state = { down: false, status: 0, body: "", headers: {} };
  const error = (status: number, code: string) =>
    new BunResponse(`<Error><Code>${code}</Code></Error>`, { status });

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const url = new URL(request.url);
      const key = decodeURIComponent(
        url.pathname.split("/").slice(2).join("/"),
      );
      if (request.method === "GET" && key === "") {
        const prefix = url.searchParams.get("prefix") ?? "";
        lists.push(prefix);
        await held.get(prefix);
        if (state.down) return error(503, "SlowDown");
        const found = [...objects].filter((k) => k.startsWith(prefix));
        return new BunResponse(
          `<?xml version="1.0"?><ListBucketResult><Name>fake</Name><Prefix>${prefix}</Prefix><KeyCount>${found.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${found
            .map(
              (k) =>
                `<Contents><Key>${k}</Key><Size>1</Size><LastModified>2026-12-01T00:00:00.000Z</LastModified></Contents>`,
            )
            .join("")}</ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }
      // NOTE: where a redirect of `state` leads: a place that says yes to anything.
      if (key === "elsewhere") return new BunResponse(null, { status: 204 });
      if (request.method !== "DELETE") return error(501, "NotImplemented");
      deletes.push(key);
      request.signal.addEventListener("abort", () => aborted.push(key));
      await held.get(key);
      if (state.status)
        return new BunResponse(state.body || null, {
          status: state.status,
          headers: state.headers,
        });
      if (state.down) return error(503, "SlowDown");
      if (refused.has(key)) return error(403, "AccessDenied");
      objects.delete(key);
      return new BunResponse(null, { status: 204 });
    },
  });

  const restoreAbortSignal = installNativeAbortSignal();
  const saved = config.attachments;
  config.attachments = {
    ...(saved ?? {
      maxBytes: 25 * 1024 * 1024,
      inlineMaxBytes: 1024 * 1024,
      urlTtlSeconds: 300,
    }),
    endpoint: `http://127.0.0.1:${server.port}`,
    bucket: "fake",
    accessKeyId: "fake",
    secretAccessKey: "fake",
    region: "auto",
  } as NonNullable<typeof config.attachments>;

  return {
    objects,
    refused,
    deletes,
    aborted,
    lists,
    state,
    // NOTE: the next requests for `key` (or for a list of that prefix) wait until the returned
    // function is called.
    hold(key: string): () => void {
      const gate = Promise.withResolvers<void>();
      held.set(key, gate.promise);
      return () => {
        held.delete(key);
        gate.resolve();
      };
    },
    stop() {
      config.attachments = saved;
      restoreAbortSignal();
      server.stop(true);
    },
  };
}
