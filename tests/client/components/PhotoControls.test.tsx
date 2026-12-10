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
  within,
} from "@testing-library/react";
import { PhotoControls } from "@/client/components/people/PhotoControls";
import { ToastProvider } from "@/client/components/Toast";
import { installFakeApi, reply } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#208, part 2. Picking, cropping, sending and removing a photo, mine or an
// agent's.

const PHOTO = "/api/v1/photos/0b9a6f0e-6d0f-4d8e-9a43-1f0f6a1b2c3d";
const NEXT = "/api/v1/photos/9d2c1b0a-1111-4d8e-9a43-1f0f6a1b2c3d";

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

// NOTE: happy-dom has no canvas; the stand-in records what is drawn and answers a WebP blob.
const drawn: unknown[][] = [];
const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalToBlob = HTMLCanvasElement.prototype.toBlob;

let restoreApi: (() => void) | null = null;

beforeEach(() => {
  happyDom().setURL("http://localhost:3000/settings/profile");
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
});

afterEach(() => {
  cleanup();
  restoreApi?.();
  restoreApi = null;
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  HTMLCanvasElement.prototype.toBlob = originalToBlob;
});

afterAll(() => happyDom().setURL("about:blank"));

function mount(props: {
  avatarUrl: string | null;
  agentId?: string;
  onChange?: (url: string | null) => void;
}) {
  const changes: Array<string | null> = [];
  render(
    <ToastProvider>
      <PhotoControls
        avatarUrl={props.avatarUrl}
        agentId={props.agentId}
        onChange={props.onChange ?? ((url) => changes.push(url))}
      />
    </ToastProvider>,
  );
  return changes;
}

function pickFile(file: File) {
  const input = screen.getByTestId("photo-input") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
}

// NOTE: the picked picture "loads" at the given natural size.
async function loadPicture(width: number, height: number) {
  const frame = await screen.findByTestId("photo-crop-frame");
  const img = frame.querySelector("img") as HTMLImageElement;
  Object.defineProperty(img, "naturalWidth", { value: width });
  Object.defineProperty(img, "naturalHeight", { value: height });
  fireEvent.load(img);
  return frame;
}

// NOTE: the confirmation's own Remove photo, not the one on the page that opened it.
const confirmButton = () =>
  within(screen.getByRole("dialog")).getByRole("button", {
    name: "Remove photo",
  });

const slider = () => screen.getByRole("slider") as HTMLInputElement;

const png = (bytes = 10) =>
  new File([new Uint8Array(bytes)], "me.png", { type: "image/png" });

describe("PhotoControls", () => {
  test("without a photo there is Upload and no Remove; with one, Change and Remove", () => {
    mount({ avatarUrl: null });
    expect(screen.getByRole("button", { name: "Upload photo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull();
    cleanup();
    // NOTE: a Google picture is not a photo the app can remove.
    mount({ avatarUrl: "https://lh3.googleusercontent.com/a/x" });
    expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull();
    cleanup();
    mount({ avatarUrl: PHOTO });
    expect(screen.getByRole("button", { name: "Change photo" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove photo" })).toBeTruthy();
  });

  test("a file that is not JPEG, PNG or WebP, or past 25 MB, is refused before any crop", async () => {
    const api = installFakeApi({});
    restoreApi = api.restore;
    mount({ avatarUrl: null });
    pickFile(new File(["<svg/>"], "x.svg", { type: "image/svg+xml" }));
    expect(
      await screen.findByText("Pick a JPEG, PNG or WebP image."),
    ).toBeTruthy();
    pickFile(png(25 * 1024 * 1024 + 1));
    expect(
      await screen.findByText("This image is larger than 25 MB."),
    ).toBeTruthy();
    expect(screen.queryByTestId("photo-crop-frame")).toBeNull();
    expect(api.calls).toHaveLength(0);
  });

  test("a picked picture is cropped where it was moved and zoomed, and sent as the body", async () => {
    const api = installFakeApi({
      "PUT /api/v1/me/photo": () => ({ avatarUrl: NEXT }),
    });
    restoreApi = api.restore;
    const changes = mount({ avatarUrl: null });
    pickFile(png());
    const frame = await loadPicture(1024, 512);
    // NOTE: centred, the 256 px square shows the middle 512 px of the picture.
    fireEvent.keyDown(frame, { key: "ArrowRight" });
    fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save photo" }));
    await waitFor(() => expect(changes).toEqual([NEXT]));
    const put = api.calls.find((call) => call.method === "PUT");
    expect(put?.path).toBe("/api/v1/me/photo");
    expect(put?.headers["content-type"]).toBe("image/webp");
    // NOTE: scale 0.5 at zoom 1, so the 8 px step is 16 px of the picture; zoom 2 about the centre
    // halves the side and keeps the centre: the 256 px of the picture from (400, 128) fill the 512 px
    // output, so the whole picture is drawn twice its size from (-800, -256) (fazer-ai/projects#441
    // draws it whole and lets the canvas cut it, which also leaves room for a zoom out).
    const [dx, dy, width, height] = drawn[0] as number[];
    expect([dx, dy, width, height]).toEqual([-800, -256, 2048, 1024]);
    expect(await screen.findByText("Photo saved")).toBeTruthy();
  });

  // NOTE: Codex r4 on #386. A picked picture in the crop dialog is unsaved work: Escape, the
  // backdrop, Cancel and Back ask before dropping it, as every modal with input does
  // (docs/unsaved-changes.md). Keep editing leaves the crop as it was; Discard closes.
  test("closing the crop with a picture in it asks before dropping it", async () => {
    const api = installFakeApi({});
    restoreApi = api.restore;
    mount({ avatarUrl: null });
    pickFile(png());
    const frame = await loadPicture(1024, 512);
    fireEvent.keyDown(frame, { key: "ArrowRight" });
    fireEvent.keyDown(frame, { key: "Escape" });
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(screen.getByTestId("photo-crop-frame")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(screen.queryByTestId("photo-crop-frame")).toBeNull(),
    );
    expect(api.calls).toHaveLength(0);
  });

  test("a refused upload keeps the dialog open with the server's message", async () => {
    const api = installFakeApi({
      "PUT /api/v1/me/photo": () =>
        reply(422, { error: "The photo must be a JPEG, PNG or WebP image" }),
    });
    restoreApi = api.restore;
    const changes = mount({ avatarUrl: null });
    pickFile(png());
    await loadPicture(300, 300);
    fireEvent.click(screen.getByRole("button", { name: "Save photo" }));
    expect(
      await screen.findByText("The photo must be a JPEG, PNG or WebP image"),
    ).toBeTruthy();
    expect(screen.getByTestId("photo-crop-frame")).toBeTruthy();
    expect(changes).toEqual([]);
  });

  // NOTE: fazer-ai/projects#424. Scrolling over the picture zooms it, up to zoom in, within the
  // slider's limits, and holds the scroll back so the dialog does not move.
  test("scrolling over the picture zooms it, within the slider's limits", async () => {
    restoreApi = installFakeApi({}).restore;
    mount({ avatarUrl: null });
    pickFile(png());
    const frame = await loadPicture(1024, 512);
    expect(Number(slider().value)).toBe(1);
    // NOTE: read on the frame's parent, before the event reaches the document: the dialog's scroll
    // lock cancels there every wheel that has nothing to scroll, which in happy-dom is all of them,
    // while in a browser the dialog's body would scroll under the picture.
    const heldBack: boolean[] = [];
    frame.parentElement?.addEventListener("wheel", (event) => {
      heldBack.push(event.defaultPrevented);
    });
    act(() => {
      fireEvent.wheel(frame, { deltaY: -100 });
    });
    expect(heldBack).toEqual([true]);
    const zoomed = Number(slider().value);
    expect(zoomed).toBeGreaterThan(1.1);
    expect(zoomed).toBeLessThan(1.3);
    act(() => {
      fireEvent.wheel(frame, { deltaY: 100 });
    });
    expect(Number(slider().value)).toBeCloseTo(1, 5);
    // NOTE: past either end the zoom stops at the slider's limits.
    act(() => {
      fireEvent.wheel(frame, { deltaY: 5000 });
    });
    expect(slider().value).toBe(slider().min);
    act(() => {
      fireEvent.wheel(frame, { deltaY: -50000 });
    });
    expect(slider().value).toBe(slider().max);
    // NOTE: a line of scroll counts as 16 px, as a mouse wheel reports it on some systems.
    act(() => {
      fireEvent.wheel(frame, { deltaY: 3, deltaMode: 1 });
    });
    expect(Number(slider().value)).toBeCloseTo(
      Number(slider().max) * Math.exp(-3 * 16 * 0.0015),
      5,
    );
  });

  // NOTE: fazer-ai/projects#424. The ring is drawn inside the circle's box, so the frame's
  // overflow does not cut it where the circle meets the frame's edges.
  test("the crop circle's ring is drawn inside its box", async () => {
    restoreApi = installFakeApi({}).restore;
    mount({ avatarUrl: null });
    pickFile(png());
    const frame = await loadPicture(300, 300);
    const ring = frame.querySelector(".rounded-full") as HTMLElement;
    expect(ring.className).toContain("ring-inset");
  });

  // NOTE: fazer-ai/projects#424. Removing a photo asks first; Cancel keeps it and sends nothing.
  test("Remove asks before deleting my photo, and Cancel keeps it", async () => {
    const api = installFakeApi({
      "DELETE /api/v1/me/photo": () => ({ avatarUrl: null }),
    });
    restoreApi = api.restore;
    const changes = mount({ avatarUrl: PHOTO });
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    expect(await screen.findByText("Remove the photo?")).toBeTruthy();
    expect(
      screen.getByText(
        "Your avatar goes back to your Google picture or your initials. You can upload a photo again at any time.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Remove the photo?")).toBeNull(),
    );
    expect(api.calls).toHaveLength(0);
    expect(changes).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    await screen.findByText("Remove the photo?");
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    await waitFor(() => expect(changes).toEqual([null]));
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "DELETE /api/v1/me/photo",
    ]);
    await waitFor(() =>
      expect(screen.queryByText("Remove the photo?")).toBeNull(),
    );
  });

  test("a refused removal keeps the confirmation open and the photo", async () => {
    const api = installFakeApi({
      "DELETE /api/v1/me/photo": () => reply(500, { error: "boom" }),
    });
    restoreApi = api.restore;
    const changes = mount({ avatarUrl: PHOTO });
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    await screen.findByText("Remove the photo?");
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    await waitFor(() => expect(api.calls).toHaveLength(1));
    expect(screen.getByText("Remove the photo?")).toBeTruthy();
    expect(changes).toEqual([]);
  });

  test("an agent's photo goes to the agent's route, and Remove deletes it", async () => {
    const api = installFakeApi({
      "PUT /api/v1/agents/:id/photo": () => ({ avatarUrl: NEXT }),
      "DELETE /api/v1/agents/:id/photo": () => ({ avatarUrl: null }),
    });
    restoreApi = api.restore;
    const changes = mount({ avatarUrl: PHOTO, agentId: "42" });
    pickFile(png());
    await loadPicture(300, 300);
    fireEvent.click(screen.getByRole("button", { name: "Save photo" }));
    await waitFor(() => expect(changes).toEqual([NEXT]));
    // NOTE: the save closed the crop, whose Back guard pops its history entry on the way out; in
    // happy-dom that traversal lands on about:blank, where a request has no origin. A browser lands
    // back on the page (checked in Chromium). The address is set again rather than given a history
    // entry of its own: a `replaceState` here outlived this file and broke NavGuard.test.tsx's Back
    // trap in the same process (CI run 38288883574).
    happyDom().setURL("http://localhost:3000/settings/profile");
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    expect(
      await screen.findByText(
        "The agent goes back to its icon. You can upload a photo again at any time.",
      ),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    await waitFor(() => expect(changes).toEqual([NEXT, null]));
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /api/v1/agents/42/photo",
      "DELETE /api/v1/agents/42/photo",
    ]);
  });
});
