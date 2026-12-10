import { describe, expect, test } from "bun:test";
import { generateVAPIDKeys, setVapidDetails } from "web-push";
import {
  DEFAULT_PUSH_ENDPOINT_HOSTS,
  parsePushConfig,
  pushEndpointAllowed,
} from "@/api/features/notifications/push/push.settings";

// NOTE: fazer-ai/projects#705. The channel is off without the VAPID keys, refuses to boot with only
// some of them, and the endpoints the server will POST to are a closed list: a subscription is a URL
// a signed-in person hands the server, and without the list any account could make it call an
// address of its own network.

const keys = generateVAPIDKeys();
const full = {
  VAPID_PUBLIC_KEY: keys.publicKey,
  VAPID_PRIVATE_KEY: keys.privateKey,
  VAPID_SUBJECT: "mailto:ops@example.com",
};

describe("parsePushConfig", () => {
  test("no VAPID variable is the channel off", () => {
    expect(parsePushConfig({})).toBeNull();
    expect(
      parsePushConfig({
        VAPID_PUBLIC_KEY: " ",
        VAPID_PRIVATE_KEY: "",
        VAPID_SUBJECT: "",
      }),
    ).toBeNull();
  });

  test("some but not all of them refuses to boot, naming what is missing", () => {
    expect(() => parsePushConfig({ VAPID_PUBLIC_KEY: keys.publicKey })).toThrow(
      /missing VAPID_PRIVATE_KEY, VAPID_SUBJECT/,
    );
    expect(() => parsePushConfig({ ...full, VAPID_SUBJECT: "" })).toThrow(
      /missing VAPID_SUBJECT/,
    );
  });

  test("the pair web-push generates is accepted, with the browsers' push services by default", () => {
    const config = parsePushConfig(full);
    expect(config).toEqual({
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      subject: "mailto:ops@example.com",
      endpointHosts: [...DEFAULT_PUSH_ENDPOINT_HOSTS],
    });
  });

  test("padded keys are taken without the padding, which web-push refuses (Codex r8 on #758)", () => {
    const config = parsePushConfig({
      ...full,
      VAPID_PUBLIC_KEY: `${keys.publicKey}=`,
      VAPID_PRIVATE_KEY: `${keys.privateKey}=`,
    });
    expect(config?.publicKey).toBe(keys.publicKey);
    expect(config?.privateKey).toBe(keys.privateKey);
    expect(() =>
      setVapidDetails(
        "mailto:ops@example.com",
        config?.publicKey ?? "",
        config?.privateKey ?? "",
      ),
    ).not.toThrow();
  });

  test("keys that are not a P-256 pair in base64url, and a subject that is neither mailto: nor https:, are refused", () => {
    expect(() =>
      parsePushConfig({ ...full, VAPID_PUBLIC_KEY: keys.privateKey }),
    ).toThrow(/VAPID_PUBLIC_KEY/);
    expect(() =>
      parsePushConfig({ ...full, VAPID_PRIVATE_KEY: keys.publicKey }),
    ).toThrow(/VAPID_PRIVATE_KEY/);
    expect(() =>
      parsePushConfig({ ...full, VAPID_PUBLIC_KEY: "not base64!" }),
    ).toThrow(/VAPID_PUBLIC_KEY/);
    expect(() =>
      parsePushConfig({ ...full, VAPID_SUBJECT: "ops@example.com" }),
    ).toThrow(/VAPID_SUBJECT/);
    expect(() =>
      parsePushConfig({ ...full, VAPID_SUBJECT: "http://example.com/contact" }),
    ).toThrow(/VAPID_SUBJECT/);
    expect(
      parsePushConfig({ ...full, VAPID_SUBJECT: "https://example.com/contact" })
        ?.subject,
    ).toBe("https://example.com/contact");
  });

  test("WEB_PUSH_ENDPOINT_HOSTS replaces the list, and refuses what is not a host name", () => {
    expect(
      parsePushConfig({
        ...full,
        WEB_PUSH_ENDPOINT_HOSTS: " Localhost , *.push.test ",
      })?.endpointHosts,
    ).toEqual(["localhost", "*.push.test"]);
    for (const bad of ["https://localhost", "localhost:9000", "a/b", "*"]) {
      expect(() =>
        parsePushConfig({ ...full, WEB_PUSH_ENDPOINT_HOSTS: bad }),
      ).toThrow(/WEB_PUSH_ENDPOINT_HOSTS/);
    }
  });
});

describe("pushEndpointAllowed", () => {
  const production = {
    endpointHosts: [...DEFAULT_PUSH_ENDPOINT_HOSTS],
  };

  test("the browsers' own push services pass", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
      "https://wns2-par02p.notify.windows.com/w/?token=x",
      "https://web.push.apple.com/QGRk",
    ]) {
      expect(pushEndpointAllowed(endpoint, production)).toBe(true);
    }
  });

  test("anything else is refused: another host, a look-alike, an address of the network, credentials, http", () => {
    for (const endpoint of [
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/sub",
      "https://fcm.googleapis.com.evil.test/x",
      "https://evilfcm.googleapis.com/x",
      "https://push.apple.com/x",
      "https://evilpush.apple.com/x",
      // NOTE: a listed host behind credentials, built by the URL API so no literal reads as an address.
      Object.assign(new URL("https://fcm.googleapis.com/x"), {
        username: "user",
        password: "pass",
      }).href,
      // NOTE: read as a Mozilla host by the WHATWG parser and as 127.0.0.1 by the legacy `url.parse`
      // web-push 3.x sent with (Codex r6 on #758): not canonical, so refused whatever parser sends.
      "https://127.0.0.1%2epush.services.mozilla.com/sub",
      "https://FCM.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:443/fcm/send/abc",
      "http://fcm.googleapis.com/fcm/send/abc",
      "ftp://fcm.googleapis.com/x",
      "not a url",
    ]) {
      expect(pushEndpointAllowed(endpoint, production)).toBe(false);
    }
  });

  test("http is refused even for a listed host, since the transport always speaks TLS", () => {
    expect(
      pushEndpointAllowed("http://localhost:9111/sub/1", {
        endpointHosts: ["localhost"],
      }),
    ).toBe(false);
    expect(
      pushEndpointAllowed("https://localhost:9111/sub/1", {
        endpointHosts: ["localhost"],
      }),
    ).toBe(true);
  });
});
