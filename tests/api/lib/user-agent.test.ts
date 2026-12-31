import { expect, test } from "bun:test";
import { deviceFromUserAgent } from "@/api/lib/user-agent";

const ANDROID =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko)";

test("a browser built on Chrome goes by its own name, and Chrome by its own", () => {
  const browsers = [
    `${ANDROID} Chrome/140.0.0.0 Mobile Safari/537.36`,
    `${ANDROID} Chrome/140.0.0.0 Mobile Safari/537.36 EdgA/140.0.0.0`,
    `${ANDROID} SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36`,
    `${ANDROID} Chrome/140.0.0.0 Mobile Safari/537.36 OPR/91.0.0.0`,
  ].map(deviceFromUserAgent);
  expect(browsers).toEqual(
    ["Chrome", "Edge", "Samsung Internet", "Opera"].map((browser) => ({
      browser,
      os: "Android",
    })),
  );
});

test("on an iPhone, Chrome and Firefox are not taken for the Safari they name", () => {
  const names = ["CriOS/140.0.0.0", "FxiOS/140.0", "Version/18.0"].map(
    (token) =>
      deviceFromUserAgent(
        `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${token} Mobile/15E148 Safari/604.1`,
      ),
  );
  expect(names).toEqual(
    ["Chrome", "Firefox", "Safari"].map((browser) => ({ browser, os: "iOS" })),
  );
});
