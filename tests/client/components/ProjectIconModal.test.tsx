/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import type { ProjectTreeNode as ProjectNode } from "@/client/lib/projects";
import type { ProjectIcon } from "@/shared/project-icon";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { deferred, type FakeCall, installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#441. The project's menu opens the icon dialog: the colored circle and the
// color, an emoji from a searchable list with the viewer's recent picks, or an image cropped square
// (whole, for a wide logo) and uploaded as the body. Each pick lands in the tree at once and keeps
// the color.

await stubModule("react-i18next", reactI18nextMock());

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "USER", email: "a@example.com" } }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { resetEmojiForTests } = await import("@/client/lib/projectIcons");

const { ProjectActionsProvider } = await import(
  "@/client/components/projects/ProjectActions"
);
const { ProjectTree } = await import(
  "@/client/components/projects/ProjectTree"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);

const IMAGE = "/api/v1/projects/2/icon/0b9a6f0e-6d0f-4d8e-9a43-1f0f6a1b2c3d";

const EMOJI = [
  {
    emoji: "🚀",
    label: "rocket",
    tags: ["space", "launch"],
    group: "travel-places",
  },
  {
    emoji: "☕",
    label: "hot beverage",
    tags: ["café", "coffee"],
    group: "food-drink",
  },
  {
    emoji: "😀",
    label: "grinning face",
    tags: ["face"],
    group: "smileys-emotion",
  },
];

function node(id: string, title: string, extra: Partial<ProjectNode> = {}) {
  return {
    id,
    title,
    kind: "STANDARD",
    parentId: null,
    color: null,
    icon: { kind: "color" },
    isPrivate: false,
    access: "PUBLIC",
    parentVisibility: null,
    accessFromId: null,
    visibility: "public",
    archivedAt: null,
    mergedIntoId: null,
    merged: false,
    sortOrder: 1024,
    openCount: 0,
    subtreeOpenCount: 0,
    hasClosedTasks: false,
    memberIds: [],
    canManage: true,
    ...extra,
  } as ProjectNode;
}

let server: ProjectNode[] = [];
let api: ReturnType<typeof installFakeApi>;

const detail = (project: ProjectNode) => ({
  ...project,
  description: null,
  ownerId: "1",
  path: [],
  inheritingBelow: 0,
});

function change(id: string, next: Partial<ProjectNode>) {
  server = server.map((p) => (p.id === id ? { ...p, ...next } : p));
  return detail(server.find((p) => p.id === id) as ProjectNode);
}

const idOf = (call: FakeCall) => call.path.split("/")[4] as string;

function routes() {
  return {
    "GET /api/v1/projects/tree": () => ({ data: server }),
    "GET /api/v1/emoji": () => ({ data: EMOJI }),
    "PATCH /api/v1/projects/:id": (call: FakeCall) => {
      const body = call.body as {
        color?: string | null;
        icon?: ProjectIcon;
      };
      return change(idOf(call), {
        ...(body.color !== undefined && { color: body.color }),
        ...(body.icon !== undefined && { icon: body.icon }),
      });
    },
    "PUT /api/v1/projects/:id/icon": (call: FakeCall) =>
      change(idOf(call), { icon: { kind: "image", url: IMAGE } }),
    "POST /api/v1/tasks/search": () => ({
      data: [],
      total: 0,
      limit: 1,
      offset: 0,
    }),
  };
}

// NOTE: happy-dom has no canvas; the stand-in records what is drawn and answers a WebP blob.
const drawn: unknown[][] = [];
const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalToBlob = HTMLCanvasElement.prototype.toBlob;

// NOTE: the upload goes through `appFetch`, which builds its URL from the page's origin.
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
afterAll(() => happyDom().setURL("about:blank"));

beforeEach(() => {
  happyDom().setURL("http://localhost:3000/");
  localStorage.clear();
  drawn.length = 0;
  HTMLCanvasElement.prototype.getContext = function getContext() {
    return {
      imageSmoothingQuality: "low",
      drawImage: (...args: unknown[]) => drawn.push(args.slice(1)),
    };
  } as unknown as typeof originalGetContext;
  HTMLCanvasElement.prototype.toBlob = function toBlob(callback, type) {
    callback(new Blob([new Uint8Array([1, 2, 3])], { type: type ?? "" }));
  };
  server = [
    node("1", "Pessoal", { kind: "PERSONAL", isPrivate: true }),
    node("2", "Chatwoot", { color: "#2563eb" }),
  ];
  api = installFakeApi(routes());
});

afterEach(() => {
  resetEmojiForTests();
  cleanup();
  api.restore();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  HTMLCanvasElement.prototype.toBlob = originalToBlob;
});

function renderTree() {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter initialEntries={["/"]}>
          <SidebarProvider>
            <TasksLiveProvider enabled={false}>
              <ProjectTreeProvider>
                <ProjectActionsProvider>
                  <ProjectTree />
                </ProjectActionsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </SidebarProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

// NOTE: read from the DOM, since an open dialog hides the page behind it from the accessibility tree.
function treeLink(title: string): HTMLElement {
  const links = document.querySelectorAll<HTMLElement>(
    'nav[aria-label="Projects"] a',
  );
  const link = [...links].find((a) => a.textContent?.includes(title));
  if (!link) throw new Error(`no link for ${title} in the tree`);
  return link;
}

const glyphIn = (element: HTMLElement) =>
  element.querySelector<HTMLElement>("[data-project-glyph]");

async function openIconDialog(title: string) {
  await waitFor(() => expect(treeLink(title)).toBeInTheDocument());
  const trigger = screen.getByRole("button", { name: `Actions for ${title}` });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: "Icon" }));
  });
  return screen.findByRole("dialog", { name: `Icon of “${title}”` });
}

const patches = () =>
  api.calls.filter((call) => call.method === "PATCH").map((call) => call.body);

describe("the project icon dialog", () => {
  test("an emoji picked from the list is drawn in the tree, keeps the color and becomes a recent pick", async () => {
    renderTree();
    let dialog = await openIconDialog("Chatwoot");
    expect(glyphIn(treeLink("Chatwoot"))?.dataset.projectGlyph).toBe("color");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Emoji" }));
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "rocket" }),
    );
    await waitFor(() =>
      expect(patches()).toEqual([{ icon: { kind: "emoji", emoji: "🚀" } }]),
    );
    await waitFor(() =>
      expect(glyphIn(treeLink("Chatwoot"))?.textContent).toBe("🚀"),
    );
    expect(server.find((p) => p.id === "2")?.color).toBe("#2563eb");
    // NOTE: in the list and, now, among the recent picks.
    expect(
      within(dialog).getAllByRole("button", { name: "rocket", pressed: true }),
    ).toHaveLength(2);
    // NOTE: the preview shows it on both themes.
    const preview = within(dialog).getByRole("img", {
      name: "Preview of the icon in the tree",
    });
    expect(
      preview.querySelectorAll('[data-project-glyph="emoji"]'),
    ).toHaveLength(2);

    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    dialog = await openIconDialog("Chatwoot");
    // NOTE: opened again, it starts on the kind the project has, with the pick among the recent.
    const recent = await within(dialog).findByRole("group", { name: "Recent" });
    expect(
      within(recent).getByRole("button", { name: "rocket" }),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r1 on #452. A write's answer belongs to the opening of the dialog that sent it.
  test("an answer that lands after the dialog moved on to another project is dropped", async () => {
    server.push(node("3", "Hub", { color: "#16a34a" }));
    const held = deferred();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "PATCH /api/v1/projects/:id": async (call: FakeCall) => {
        await held.promise;
        return routes()["PATCH /api/v1/projects/:id"](call);
      },
    });
    renderTree();
    let dialog = await openIconDialog("Chatwoot");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Emoji" }));
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "rocket" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    dialog = await openIconDialog("Hub");
    await act(async () => {
      held.resolve();
    });
    await waitFor(() =>
      expect(glyphIn(treeLink("Chatwoot"))?.textContent).toBe("🚀"),
    );
    const preview = within(dialog).getByRole("img", {
      name: "Preview of the icon in the tree",
    });
    expect(
      preview.querySelectorAll('[data-project-glyph="emoji"]'),
    ).toHaveLength(0);
  });

  test("the search ignores accents and case, and says when nothing matches", async () => {
    renderTree();
    const dialog = await openIconDialog("Chatwoot");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Emoji" }));
    await within(dialog).findByRole("button", { name: "rocket" });
    const search = within(dialog).getByRole("searchbox", {
      name: "Search emoji",
    });
    fireEvent.change(search, { target: { value: "CAFE" } });
    expect(
      within(dialog).getByRole("button", { name: "hot beverage" }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "rocket" })).toBeNull();
    fireEvent.change(search, { target: { value: "zzz" } });
    // NOTE: fazer-ai/projects#1343 (Codex r3 on #1344).
    expectEmptyState(within(dialog).getByText("No emoji matches “zzz”"));
  });

  test("the circle again keeps the color, and the color can change from the same tab", async () => {
    server = server.map((p) =>
      p.id === "2" ? { ...p, icon: { kind: "emoji", emoji: "🚀" } } : p,
    );
    renderTree();
    const dialog = await openIconDialog("Chatwoot");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Color" }));
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Use the colored circle/ }),
    );
    await waitFor(() =>
      expect(glyphIn(treeLink("Chatwoot"))?.dataset.projectGlyph).toBe("color"),
    );
    fireEvent.click(within(dialog).getByRole("radio", { name: "Red" }));
    await waitFor(() =>
      expect(patches()).toEqual([
        { icon: { kind: "color" } },
        { color: "#ef4444" },
      ]),
    );
  });

  test("an SVG is refused before any crop; a wide logo is cropped whole and uploaded as the body", async () => {
    renderTree();
    const dialog = await openIconDialog("Chatwoot");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Image" }));
    const input = screen.getByTestId("project-icon-input") as HTMLInputElement;
    const pickFile = (file: File) => {
      Object.defineProperty(input, "files", {
        value: [file],
        configurable: true,
      });
      fireEvent.change(input);
    };
    pickFile(new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" }));
    expect(
      await screen.findByText(
        "Pick a PNG, JPEG or WebP image. SVG is not accepted.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("photo-crop-frame")).toBeNull();

    pickFile(new File([new Uint8Array(10)], "logo.png", { type: "image/png" }));
    const frame = await screen.findByTestId("photo-crop-frame");
    const img = frame.querySelector("img") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 600 });
    Object.defineProperty(img, "naturalHeight", { value: 300 });
    fireEvent.load(img);
    // NOTE: zoomed out as far as the whole logo fits: half of what covers the square.
    await waitFor(() =>
      expect((screen.getByRole("slider") as HTMLInputElement).min).toBe("0.5"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Use this image" }));
    await waitFor(() =>
      expect(glyphIn(treeLink("Chatwoot"))?.dataset.projectGlyph).toBe("image"),
    );
    const put = api.calls.find((call) => call.method === "PUT");
    expect(put?.path).toBe("/api/v1/projects/2/icon");
    expect(put?.headers["content-type"]).toBe("image/webp");
    // NOTE: the whole 600x300 logo across the 512 px square, centred, the rest transparent.
    expect(drawn[0]).toEqual([0, 128, 512, 256]);
    expect(
      glyphIn(treeLink("Chatwoot"))?.querySelector("img")?.getAttribute("src"),
    ).toBe(`${IMAGE}?size=64`);

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(glyphIn(treeLink("Chatwoot"))?.dataset.projectGlyph).toBe("color"),
    );
    expect(patches()).toEqual([{ icon: { kind: "color" } }]);
  });
});
