import { api } from "@/client/lib/api";
import type { BugReportContextPayload } from "@/client/lib/bugReportContext";
import { settled } from "@/client/lib/settled";

// NOTE: how the bug report panel talks to the server, behind an interface so its tests hand it a
// recording stub instead of a process-wide `mock.module` of the API client (docs/testing.md).

export interface BugReportPayload {
  description: string;
  context: BugReportContextPayload;
  attachments: { filename: string; contentType: string; data: string }[];
}

export type TransportResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string | null };

export interface BugReportTransport {
  // NOTE: the record the server would store, computed by the code that stores it.
  // NOTE: `account` is the account the draft belongs to; the server refuses when the session is
  // another one (a sign-in on another tab).
  preview: (
    payload: BugReportPayload,
    account: string | null,
  ) => Promise<TransportResult<unknown>>;
  send: (
    payload: BugReportPayload,
    account: string | null,
  ) => Promise<TransportResult<{ deduplicated: boolean }>>;
}

function errorMessage(error: unknown): string | null {
  const value = (error as { value?: unknown } | null)?.value;
  if (value && typeof value === "object" && "error" in value) {
    const message = (value as { error: unknown }).error;
    if (typeof message === "string") return message;
  }
  return null;
}

// NOTE: Codex r1 on #1015. Both calls go through `settled`: a request that never completes (offline,
// a body cut while it downloads) is a failure like an HTTP error, so the panel's preview stops
// waiting and a send says it failed, with the draft kept for a retry.
export const apiTransport: BugReportTransport = {
  async preview(payload, account) {
    const { data, error } = await settled(
      api.api.v1["bug-reports"].post(payload, {
        query: { preview: "true", ...(account ? { account } : {}) },
      }),
    );
    if (data && "report" in data) return { ok: true, value: data.report };
    return { ok: false, error: errorMessage(error) };
  },
  async send(payload, account) {
    const { data, error } = await settled(
      api.api.v1["bug-reports"].post(payload, {
        query: account ? { account } : {},
      }),
    );
    if (data && "deduplicated" in data) {
      return { ok: true, value: { deduplicated: data.deduplicated } };
    }
    return { ok: false, error: errorMessage(error) };
  },
};
