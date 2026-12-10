import { ClickUpClient } from "@/shared/portability/clickup/client";
import { memoryStaging } from "@/shared/portability/http";

export interface Seen {
  url: URL;
  init: RequestInit;
  at: number;
}

export const TOKEN = "token-de-exemplo";

// NOTE: A fake ClickUp: answers from `route`, records every request and the fake clock's time.
export function fakeClickUp(
  route: (url: URL, n: number) => Response,
  options: { dns?: Record<string, string[]> } = {},
) {
  let clock = 0;
  const dns: Record<string, string[]> = {
    "api.clickup.com": ["3.3.3.3"],
    "t9001.p.clickup-attachments.com": ["3.3.3.4"],
    "bucket.s3.amazonaws.com": ["52.216.0.1"],
    ...options.dns,
  };
  const seen: Seen[] = [];
  const sleeps: number[] = [];
  const client = (staging = memoryStaging()) =>
    new ClickUpClient({
      token: TOKEN,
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
