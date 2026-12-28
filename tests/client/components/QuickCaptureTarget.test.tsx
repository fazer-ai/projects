/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type {
  QuickCaptureSubmit,
  QuickCaptureTarget,
} from "@/client/components/QuickCapture";
import { ToastProvider } from "@/client/components/Toast";
import { useQuickCaptureSubmit } from "@/client/components/tasks/useQuickCaptureSubmit";
import {
  QuickCaptureProvider,
  useQuickCapture,
  useQuickCaptureTarget,
} from "@/client/contexts/QuickCaptureContext";
import { installFakeApi, reply } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

const ACME: QuickCaptureTarget = { id: "2", title: "Acme Engenharia" };

function OpenButton() {
  const quickCapture = useQuickCapture();
  return (
    <button type="button" onClick={quickCapture?.open}>
      open capture
    </button>
  );
}

function ProjectScreen({ target }: { target: QuickCaptureTarget | null }) {
  useQuickCaptureTarget(target);
  return null;
}

function pressN() {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "n",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

async function type(title: string) {
  await act(async () => {});
  fireEvent.change(screen.getByRole("combobox", { name: "Task title" }), {
    target: { value: title },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
}

let restore: (() => void) | null = null;
// NOTE: the modal loads the projects and people it reads names against before it sends.
beforeEach(() => {
  restore = installFakeApi({
    "GET /api/v1/projects/tree": () => reply(200, { data: [] }),
    "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
  }).restore;
});
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

describe("the quick capture on a project page", () => {
  test("the header button and `n` both say and use the project the page shows", async () => {
    const calls: [string, string | null][] = [];
    const onSubmit: QuickCaptureSubmit = async (submission) => {
      calls.push([submission.title, submission.projectId]);
    };
    render(
      <QuickCaptureProvider onSubmit={onSubmit}>
        <ProjectScreen target={ACME} />
        <OpenButton />
      </QuickCaptureProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    const dialog = screen.getByRole("dialog", { name: "New task" });
    expect(dialog).toHaveTextContent("Acme Engenharia");
    expect(dialog).not.toHaveTextContent("Personal");
    await type("Pelo botão");
    pressN();
    expect(screen.getByRole("dialog", { name: "New task" })).toHaveTextContent(
      "Acme Engenharia",
    );
    await type("Pelo atalho");
    expect(calls).toEqual([
      ["Pelo botão", ACME.id],
      ["Pelo atalho", ACME.id],
    ]);
  });

  test("an open capture keeps the project it opened on, even when the page hands back null", async () => {
    // NOTE: a failed refresh of the project detail makes the page register null for a moment; the
    // open modal used to follow it and send the task to the Inbox (R7 review).
    const calls: (string | null)[] = [];
    const tree = (target: QuickCaptureTarget | null) => (
      <QuickCaptureProvider
        onSubmit={async (submission) => {
          calls.push(submission.projectId);
        }}
      >
        <ProjectScreen target={target} />
        <OpenButton />
      </QuickCaptureProvider>
    );
    const { rerender } = render(tree(ACME));
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    rerender(tree(null));
    const dialog = screen.getByRole("dialog", { name: "New task" });
    expect(dialog).toHaveTextContent("Acme Engenharia");
    expect(dialog).not.toHaveTextContent("Personal");
    // NOTE: asking to open it again while it is open (the header button, `n`) does not re-read the
    // page either. (The page behind the modal is hidden from the accessibility tree.)
    fireEvent.click(
      screen.getByRole("button", { name: "open capture", hidden: true }),
    );
    expect(screen.getByRole("dialog", { name: "New task" })).toHaveTextContent(
      "Acme Engenharia",
    );
    await type("Durante a falha");
    expect(calls).toEqual([ACME.id]);
  });

  test("the next time it opens, it takes the page's project as it is then", async () => {
    const calls: (string | null)[] = [];
    const tree = (target: QuickCaptureTarget | null) => (
      <QuickCaptureProvider
        onSubmit={async (submission) => {
          calls.push(submission.projectId);
        }}
      >
        <ProjectScreen target={target} />
        <OpenButton />
      </QuickCaptureProvider>
    );
    const { rerender } = render(tree(ACME));
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Task title" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("dialog", { name: "New task" })).toBeNull();
    rerender(tree(null));
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    expect(screen.getByRole("dialog", { name: "New task" })).toHaveTextContent(
      "Personal",
    );
    await type("No pessoal");
    expect(calls).toEqual([null]);
  });

  test("away from a project it goes to the personal project, as before", async () => {
    const calls: (string | null)[] = [];
    render(
      <QuickCaptureProvider
        onSubmit={async (submission) => {
          calls.push(submission.projectId);
        }}
      >
        <ProjectScreen target={null} />
        <OpenButton />
      </QuickCaptureProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    expect(screen.getByRole("dialog", { name: "New task" })).toHaveTextContent(
      "Personal",
    );
    await type("Solta");
    expect(calls).toEqual([null]);
  });

  test("leaving the project page stops prefilling it", async () => {
    const calls: (string | null)[] = [];
    const tree = (onProject: boolean) => (
      <QuickCaptureProvider
        onSubmit={async (submission) => {
          calls.push(submission.projectId);
        }}
      >
        {onProject && <ProjectScreen target={ACME} />}
        <OpenButton />
      </QuickCaptureProvider>
    );
    const { rerender } = render(tree(true));
    rerender(tree(false));
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    await type("Depois de sair");
    expect(calls).toEqual([null]);
  });

  test("the submit creates the task in that project and says where it went", async () => {
    restore?.();
    const api = installFakeApi({
      "POST /api/v1/tasks": () => reply(201, makeTask({ id: "21" })),
    });
    restore = api.restore;
    let submit: QuickCaptureSubmit | null = null;
    function Probe() {
      submit = useQuickCaptureSubmit();
      return null;
    }
    render(
      <MemoryRouter>
        <ToastProvider>
          <Probe />
        </ToastProvider>
      </MemoryRouter>,
    );
    await act(async () =>
      submit?.({
        title: "No projeto",
        projectId: ACME.id,
        projectTitle: ACME.title,
        date: null,
        time: null,
        startDate: null,
        startTime: null,
        timezone: "America/Sao_Paulo",
        recurrence: null,
        priority: 0,
        assigneeIds: [],
        labelIds: [],
        description: null,
      }),
    );
    expect(api.writes().map((call) => call.body)).toEqual([
      { title: "No projeto", projectId: "2" },
    ]);
    expect(
      screen.getByText("Task created in Acme Engenharia"),
    ).toBeInTheDocument();
  });
});
