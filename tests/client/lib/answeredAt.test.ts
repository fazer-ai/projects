/// <reference lib="dom" />

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { answeredAt } from "@/client/lib/answeredAt";
import { api } from "@/client/lib/api";
import { reportResponse } from "@/client/lib/connectivity";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#1002 (Codex r1 and r2 on #1006). A 429's reset counts from when its headers
// arrived: the Response the treaty hands back is marked then, through the app's own fetcher, even when
// its body takes long after them (the treaty resolves only once it has read the body, and gives
// `onResponse` a clone).

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
beforeEach(() => happyDom().setURL("http://localhost:3000/"));
afterAll(() => happyDom().setURL("about:blank"));

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  reportResponse();
});

test("the answer the treaty returns is marked when its headers arrived, not when its body finished", async () => {
  // NOTE: a clock of the test's own, moved only when the body is released, so the order is what is
  // measured, not the runner's speed (Codex r3 on #1006).
  let clock = 1_000;
  const realNow = performance.now.bind(performance);
  performance.now = () => clock;
  try {
    const fake = installFakeApi({
      "GET /api/v1/admin/agents": () =>
        new Response(
          new ReadableStream({
            start(controller) {
              setTimeout(() => {
                clock = 6_000;
                controller.enqueue(
                  new TextEncoder().encode('{"error":"Too many requests"}'),
                );
                controller.close();
              }, 20);
            },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "RateLimit-Reset": "1",
            },
          },
        ),
    });
    restore = fake.restore;
    const { error, response } = await api.api.v1.admin.agents.get({
      query: { page: 1, pageSize: 20 },
    });
    expect(error?.status as number).toBe(429);
    expect(clock).toBe(6_000);
    expect(answeredAt(response)).toBe(1_000);
  } finally {
    performance.now = realNow;
  }
});
