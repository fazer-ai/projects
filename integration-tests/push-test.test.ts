import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { generateVAPIDKeys } from "web-push";
import {
  PUSH_MAX_FAILURES,
  PUSH_REQUEST_TIMEOUT_MS,
  type PushPayload,
  pushTransport,
} from "@/api/features/notifications/push/push.service";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { people } from "./helpers/collaboration";
import { createKeyByCookie, json, withBearer } from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#1129. The test push a person sends from Settings → Notifications: one push
// to each enabled browser of theirs, straight through the transport (no notification row, no job),
// answering what the push service said for each, with the delivery's rules for the answer (404 and
// 410 delete the subscription, any other failure counts toward disabling it).

const ENDPOINT = "https://push.example.test/sub/browser-1";
const OTHER = "https://push.example.test/sub/browser-2";
const KEYS = { p256dh: "BPublicKeyOfTheBrowser", auth: "authsecret" };

const saved = { push: config.push, send: pushTransport.send };
const sent: Array<{
  endpoint: string;
  payload: PushPayload;
  urgency: string;
  timeout: number;
}> = [];
let answer: (endpoint: string) => number | "timeout" = () => 201;

beforeAll(() => {
  const keys = generateVAPIDKeys();
  config.push = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: "mailto:ops@example.test",
    endpointHosts: ["push.example.test"],
  };
  pushTransport.send = async (subscription, payload, options) => {
    sent.push({
      endpoint: subscription.endpoint,
      payload: JSON.parse(payload) as PushPayload,
      urgency: options.urgency,
      timeout: options.timeout,
    });
    const status = answer(subscription.endpoint);
    if (status === "timeout") throw new Error("socket hang up");
    if (status >= 200 && status < 300) return { statusCode: status };
    throw Object.assign(new Error(`push service answered ${status}`), {
      statusCode: status,
    });
  };
});

afterAll(() => {
  config.push = saved.push;
  pushTransport.send = saved.send;
});

beforeEach(() => {
  sent.length = 0;
  answer = () => 201;
});

const subscribe = (
  headers: Record<string, string>,
  endpoint: string,
  language = "pt-BR",
  userAgent = "Mozilla/5.0 Chrome/131.0",
) =>
  json(
    "/api/v1/me/push-subscription",
    "PUT",
    { endpoint, expirationTime: null, keys: KEYS },
    { ...headers, "accept-language": language, "user-agent": userAgent },
  );

const sendTest = (headers: Record<string, string>, endpoint?: string) =>
  json("/api/v1/me/push/test", "POST", endpoint ? { endpoint } : {}, headers);

type Result = {
  outcome: string;
  status: number | null;
  userAgent: string | null;
  thisBrowser: boolean;
};

describeIntegration("Web Push test", () => {
  test("goes to every enabled browser of mine, in its own language, and answers what each push service said", async () => {
    const { lucas, asLucas, asAna } = await people();
    await okJson(await subscribe(asLucas, ENDPOINT, "pt-BR", "Chrome macOS"));
    await okJson(await subscribe(asLucas, OTHER, "en", "Firefox Linux"));
    await okJson(
      await subscribe(asAna, "https://push.example.test/sub/ana", "pt-BR"),
    );
    await prisma.pushSubscription.create({
      data: {
        userId: lucas.id,
        endpoint: "https://push.example.test/sub/stopped",
        p256dh: KEYS.p256dh,
        auth: KEYS.auth,
        disabledAt: new Date(),
        failures: PUSH_MAX_FAILURES,
      },
    });

    const { results } = await okJson<{ results: Result[] }>(
      await sendTest(asLucas, ENDPOINT),
    );

    expect(sent.map((each) => each.endpoint).sort()).toEqual(
      [ENDPOINT, OTHER].sort(),
    );
    const pt = sent.find((each) => each.endpoint === ENDPOINT);
    const en = sent.find((each) => each.endpoint === OTHER);
    expect(pt?.payload).toEqual({
      title: "Notificação de teste",
      body: "As notificações push chegam a este navegador.",
      url: "/settings/notifications",
      tag: expect.stringMatching(/^push-test-[0-9a-f-]{36}$/),
      notificationId: null,
    });
    expect(en?.payload.title).toBe("Test notification");
    expect(pt?.timeout).toBe(PUSH_REQUEST_TIMEOUT_MS);
    expect(results).toHaveLength(2);
    expect(results).toContainEqual({
      outcome: "sent",
      status: 201,
      userAgent: "Chrome macOS",
      thisBrowser: true,
    });
    expect(results).toContainEqual({
      outcome: "sent",
      status: 201,
      userAgent: "Firefox Linux",
      thisBrowser: false,
    });
    const rows = await prisma.pushSubscription.findMany({
      where: { userId: lucas.id, disabledAt: null },
    });
    expect(rows.every((row) => row.lastSuccessAt !== null)).toBe(true);
    // NOTE: a test is not an event: nothing lands in the Inbox or the job queue.
    expect(
      await prisma.notification.count({ where: { userId: lucas.id } }),
    ).toBe(0);
  });

  test("a 404 or 410 deletes the browser, another failure counts, and the fifth in a row disables it", async () => {
    const { lucas, asLucas } = await people();
    const gone = "https://push.example.test/sub/expired";
    await okJson(await subscribe(asLucas, ENDPOINT));
    await okJson(await subscribe(asLucas, gone));
    await prisma.pushSubscription.update({
      where: { endpoint: ENDPOINT },
      data: { failures: PUSH_MAX_FAILURES - 2 },
    });
    answer = (endpoint) => (endpoint === gone ? 410 : 500);

    const first = await okJson<{ results: Result[] }>(await sendTest(asLucas));
    expect(
      first.results.map((each) => [each.outcome, each.status]).sort(),
    ).toEqual([
      ["failed", 500],
      ["gone", 410],
    ]);
    expect(
      (
        await prisma.pushSubscription.findMany({ where: { userId: lucas.id } })
      ).map((row) => row.endpoint),
    ).toEqual([ENDPOINT]);

    answer = () => "timeout";
    const second = await okJson<{ results: Result[] }>(await sendTest(asLucas));
    expect(second.results).toEqual([
      expect.objectContaining({ outcome: "disabled", status: null }),
    ]);
    const row = await prisma.pushSubscription.findUniqueOrThrow({
      where: { endpoint: ENDPOINT },
    });
    expect(row.failures).toBe(PUSH_MAX_FAILURES);
    expect(row.disabledAt).not.toBeNull();

    // NOTE: a disabled browser is not sent to, and with nothing enabled the answer is empty.
    sent.length = 0;
    const third = await okJson<{ results: Result[] }>(await sendTest(asLucas));
    expect(third.results).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  test("each test is a notification of its own, so a second one alerts again", async () => {
    const { asLucas } = await people();
    await okJson(await subscribe(asLucas, ENDPOINT));
    await okJson(await sendTest(asLucas));
    await okJson(await sendTest(asLucas));
    const [first, second] = sent.map((each) => each.payload.tag);
    expect(first).not.toBe(second);
  });

  test("a success clears the failures a browser had", async () => {
    const { asLucas } = await people();
    await okJson(await subscribe(asLucas, ENDPOINT));
    await prisma.pushSubscription.update({
      where: { endpoint: ENDPOINT },
      data: { failures: 3 },
    });
    await okJson(await sendTest(asLucas));
    const row = await prisma.pushSubscription.findUniqueOrThrow({
      where: { endpoint: ENDPOINT },
    });
    expect(row.failures).toBe(0);
  });

  test("only the session sends it, and with Web Push off it is a 409", async () => {
    const { asLucas } = await people();
    await okJson(await subscribe(asLucas, ENDPOINT));
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "bot",
      scopes: ["read", "write"],
    });
    expect((await sendTest(withBearer(key.token))).status).toBe(403);
    expect((await json("/api/v1/me/push/test", "POST", {}, {})).status).toBe(
      401,
    );
    const push = config.push;
    config.push = null;
    try {
      expect((await sendTest(asLucas)).status).toBe(409);
    } finally {
      config.push = push;
    }
    expect(sent).toHaveLength(0);
  });
});
