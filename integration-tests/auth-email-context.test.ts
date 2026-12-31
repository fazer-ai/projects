import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import api from "@/api";
import { hashPassword } from "@/api/features/auth/auth.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import { localeMiddleware } from "@/api/middlewares/locale";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";

// NOTE: docs/email.md, "What the mail says about the request" and "Language" (fazer-ai/projects#1665).

const EMAIL = "ana@example.com";
const FIREFOX =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
const IP = "203.0.113.77";

const app = new Elysia().use(localeMiddleware).use(api);

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const res = await withNativeResponse(() =>
    app.handle(
      new BunRequest(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": FIREFOX,
          "x-forwarded-for": IP,
          "accept-language": "en",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    ),
  );
  const json = (await res.json()) as Record<string, unknown>;
  await backgroundSettled();
  return { status: res.status, json };
}

const account = async (email: string, language?: string) =>
  prisma.user.create({
    data: {
      email,
      handle: email.slice(0, email.indexOf("@")),
      passwordHash: await hashPassword("old-password-123"),
      emailVerifiedAt: new Date(),
      ...(language
        ? { notificationPreference: { create: { emailLocale: language } } }
        : {}),
    },
  });

// NOTE: sign-up and sign-in codes share the address's 60-second cooldown.
const endCooldown = () => prisma.signupCode.deleteMany();

function lastMail(to = EMAIL) {
  const message = mailOutbox.filter((m) => m.to === to).at(-1);
  if (!message) throw new Error(`no mail to ${to}`);
  return message;
}
const codeIn = (text: string) => text.match(/^\d{6}$/m)?.[0] ?? "";

async function resetWithCode() {
  const { json } = await post("/auth/password/verify", {
    email: EMAIL,
    code: codeIn(lastMail().text),
  });
  clearMailOutbox();
  const reset = await post("/auth/password/reset", {
    token: json.resetToken,
    password: "new-password-123",
  });
  expect(reset.status).toBe(200);
}

describeIntegration("what an access mail says of its request", () => {
  const original = {
    accountVerification: config.accountVerification,
    signupEnabled: config.signupEnabled,
    emailCodeLoginEnabled: config.emailCodeLoginEnabled,
    trustProxy: config.trustProxy,
    defaultLocale: config.defaultLocale,
    defaultTimeZone: config.defaultTimeZone,
  };

  beforeEach(async () => {
    await account("admin@example.com");
    completeSetup();
    Object.assign(config, {
      accountVerification: "email",
      signupEnabled: true,
      emailCodeLoginEnabled: true,
      trustProxy: true,
    });
    clearMailOutbox();
  });
  afterEach(() => {
    Object.assign(config, original);
  });

  test("the five messages carry the time, the browser, the system and the address, in both parts", async () => {
    await account(EMAIL);
    const year = String(new Date().getUTCFullYear());
    const expectOrigin = (to: string) => {
      const { html, text } = lastMail(to);
      for (const part of [html, text]) {
        expect(part).toContain("Firefox, Windows");
        expect(part).toContain(IP);
        expect(part).toMatch(new RegExp(`${year}.* \\d{2}:\\d{2}.* UTC`));
      }
    };
    for (const [path, to] of [
      ["/auth/signup/start", "new@example.com"],
      ["/auth/signup/start", EMAIL],
      ["/auth/code", "other@example.com"],
      ["/auth/code", EMAIL],
      ["/auth/password/forgot", EMAIL],
    ] as const) {
      clearMailOutbox();
      await endCooldown();
      expect((await post(path, { email: to })).status).toBe(200);
      expectOrigin(to);
    }
    await resetWithCode();
    expectOrigin(EMAIL);
  });

  test("an address that has an account reads what happened before any way in", async () => {
    await account(EMAIL);
    await post("/auth/signup/start", { email: EMAIL });
    const { subject, html, text } = lastMail();
    expect(subject).toStartWith("Someone tried to sign up");
    const order = [
      "Someone tried to create an account",
      "you don't need to do anything",
      "log in with",
      "/login",
      "/forgot-password",
    ].map((needle) => text.indexOf(needle));
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    // NOTE: the preview an inbox shows is the first thing in the HTML.
    expect(html.split("need to do anything")[0]).toContain(
      "Someone tried to create an account",
    );
  });

  test("what the request wrote never reaches the mail, and an unknown part has no line", async () => {
    await post(
      "/auth/signup/start",
      { email: "a@example.com" },
      {
        "user-agent": "zzagent http://zzevil.example",
        "accept-language": "en, zzlang",
        "x-forwarded-for": "zzaddr http://zzevil.example",
      },
    );
    const { subject, html, text } = lastMail("a@example.com");
    expect(subject + html + text).not.toMatch(/zz|unknown|undefined|null/);
    expect(text).toContain("When: ");
    expect(text).not.toContain("Device");
    expect(text).not.toContain("IP address");
  });

  test("an account's mail goes in its person's language, whoever asked", async () => {
    await account(EMAIL, "pt-BR");
    await post("/auth/signup/start", { email: EMAIL });
    expect(lastMail().subject).toContain("Alguém tentou se cadastrar");
    expect(lastMail().text).toContain("Endereço IP: ");
    await endCooldown();
    await post("/auth/code", { email: EMAIL });
    expect(lastMail().subject).toContain("seu código de entrada");
    await post("/auth/password/forgot", { email: EMAIL });
    expect(lastMail().subject).toContain("redefin");
    await resetWithCode();
    expect(lastMail().text).toContain("Sobre este pedido");
  });

  test("without a known language the request decides, then the installation", async () => {
    Object.assign(config, {
      defaultLocale: "pt-BR",
      defaultTimeZone: "America/Sao_Paulo",
    });
    await account(EMAIL);
    for (const [to, language, heading] of [
      ["en@example.com", "en-GB,en;q=0.8", "Confirm your email"],
      ["ja@example.com", "ja", "Confirme seu email"],
      [EMAIL, "ja", "Tentativa de cadastro"],
    ] as const) {
      await post(
        "/auth/signup/start",
        { email: to },
        { "accept-language": language },
      );
      expect(lastMail(to).text).toContain(heading);
      expect(lastMail(to).text).toMatch(/BRT|GMT-3/);
    }
  });
});
