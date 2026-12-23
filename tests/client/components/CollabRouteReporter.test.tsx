/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useNavigate,
} from "react-router";
import { CollabRouteReporter } from "@/client/components/CollabRouteReporter";
import { installCollabEmbed } from "@/client/lib/collab-embed";

// NOTE: fazer-ai/projects#1368. Framed by the collab, every change of address the router makes is
// told to the page around the frame, with the organization's slug, so its "Open in a new tab"
// opens the screen the panel shows (fazer-ai/collab#2672).

const HOST = "https://collab.example";
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const setURL = (url: string) =>
  (window as unknown as HappyDomWindow).happyDOM.setURL(url);

let sent: { data: Record<string, unknown>; origin: string }[] = [];
let remove = () => {};

// NOTE: happy-dom fires `hashchange` on these navigations (a link, Back) even when only the path
// moves, which a browser does not, and the frame's own `hashchange` listener would then tell the
// path in place of the reporter. Registered before it, this keeps that event from reaching it, so
// only the router tells.
const swallowHashChange = (e: Event) => e.stopImmediatePropagation();
window.addEventListener("hashchange", swallowHashChange);
afterAll(() => window.removeEventListener("hashchange", swallowHashChange));

beforeEach(() => {
  setURL("https://projects.example/acme/");
  sent = [];
  const parent = {
    postMessage: (data: Record<string, unknown>, origin: string) =>
      sent.push({ data, origin }),
  } as unknown as Window;
  remove = installCollabEmbed(window, parent);
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "fazer-ai:host-shortcuts", version: 1, keys: [] },
      origin: HOST,
      source: parent,
    }),
  );
});
afterEach(() => {
  cleanup();
  remove();
});
afterAll(() => setURL("about:blank"));

const paths = () =>
  sent
    .filter((m) => m.data.type === "fazer-ai:frame-route")
    .map((m) => m.data.path);

const changes = (list: unknown[]) =>
  list.filter((p, i) => i === 0 || p !== list[i - 1]);

function Back() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>
        back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        forward
      </button>
    </>
  );
}

function App() {
  return (
    <BrowserRouter basename="/acme">
      <CollabRouteReporter />
      <Back />
      <Routes>
        <Route
          path="/"
          element={
            <>
              <Link to="/t/12?tab=a#c-3">task</Link>
              <Link to="/old">old</Link>
            </>
          }
        />
        <Route
          path="/t/:id"
          element={
            <>
              <p>task page</p>
              <Link to="/t/12?tab=b">other tab</Link>
            </>
          }
        />
        <Route path="/old" element={<Navigate to="/new" replace />} />
        <Route path="/new" element={<p>new page</p>} />
      </Routes>
    </BrowserRouter>
  );
}

describe("CollabRouteReporter", () => {
  // NOTE: Back and Forward stay inside the entries this test pushed: the suite runs in a random
  // order, and happy-dom keeps the history of the tests before it.
  test("a link, Back and Forward each tell the new path, with the slug, search and hash", async () => {
    render(<App />);
    fireEvent.click(screen.getByText("task"));
    await screen.findByText("task page");
    fireEvent.click(screen.getByText("other tab"));
    await waitFor(() => expect(paths().at(-1)).toBe("/acme/t/12?tab=b"));
    fireEvent.click(screen.getByText("back"));
    await waitFor(() => expect(paths().at(-1)).toBe("/acme/t/12?tab=a#c-3"));
    fireEvent.click(screen.getByText("forward"));
    await waitFor(() => expect(paths().at(-1)).toBe("/acme/t/12?tab=b"));
    // NOTE: a repeat of the same path is harmless (the contract), so only the changes count.
    expect(changes(paths())).toEqual([
      "/acme/",
      "/acme/t/12?tab=a#c-3",
      "/acme/t/12?tab=b",
      "/acme/t/12?tab=a#c-3",
      "/acme/t/12?tab=b",
    ]);
    expect(
      sent
        .filter((m) => m.data.type === "fazer-ai:frame-route")
        .every((m) => m.origin === HOST),
    ).toBe(true);
  });

  test("a change of search alone tells the new path", async () => {
    render(<App />);
    fireEvent.click(screen.getByText("task"));
    await screen.findByText("task page");
    fireEvent.click(screen.getByText("other tab"));
    await act(async () => {});
    expect(paths().at(-1)).toBe("/acme/t/12?tab=b");
  });

  test("a redirect ends with the final path told", async () => {
    render(<App />);
    fireEvent.click(screen.getByText("old"));
    await screen.findByText("new page");
    expect(paths().at(-1)).toBe("/acme/new");
  });
});

// NOTE: the reporter only sees the real address inside the router and outside the routes (a task
// over a list keeps the list's location in the routes), and the app mounts it there.
test("the app mounts the reporter inside the router and before the routes", async () => {
  const app = await Bun.file(
    `${import.meta.dir}/../../../src/client/App.tsx`,
  ).text();
  const router = app.indexOf("<BrowserRouter");
  const reporter = app.indexOf("<CollabRouteReporter />");
  const routes = app.indexOf("<NavGuardProvider>");
  expect(router).toBeGreaterThan(-1);
  expect(reporter).toBeGreaterThan(router);
  expect(routes).toBeGreaterThan(reporter);
});
