import { AsanaClient } from "@/shared/portability/asana/client";
import { memoryStaging } from "@/shared/portability/http";

export interface Seen {
  url: URL;
  init: RequestInit;
  at: number;
}

export const TOKEN = "token-de-exemplo";

// NOTE: A fake Asana: answers from `route` (which may be slow, to hold requests in flight), records
// every request and the fake clock's time.
export function fakeAsana(
  route: (url: URL, n: number) => Response | Promise<Response>,
  options: { dns?: Record<string, string[]> } = {},
) {
  let clock = 0;
  const dns: Record<string, string[]> = {
    "app.asana.com": ["3.3.3.3"],
    "asana-user-private-us-east-1.s3.amazonaws.com": ["52.216.0.1"],
    ...options.dns,
  };
  const seen: Seen[] = [];
  const sleeps: number[] = [];
  const client = (staging = memoryStaging(), plan: "free" | "paid" = "free") =>
    new AsanaClient({
      token: TOKEN,
      plan,
      staging,
      now: () => clock,
      resolve: async (host) => dns[host] ?? [],
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      fetch: async (input, init) => {
        const url = new URL(input);
        seen.push({ url, init, at: clock });
        return route(url, seen.length);
      },
    });
  return { client, seen, sleeps, now: () => clock };
}

export const auth = (s: Seen) =>
  (s.init.headers as Record<string, string> | undefined)?.Authorization;
