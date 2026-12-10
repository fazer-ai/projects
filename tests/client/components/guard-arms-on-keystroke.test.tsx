/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { MemoryRouter } from "react-router";
import {
  Modal,
  useModalController,
  useUnsavedChanges,
} from "@/client/components/Modal";
import { NavGuardProvider } from "@/client/components/NavGuard";
import { waitForBackGuardSettled } from "@/client/lib/unsavedGuard";

// NOTE: fazer-ai/projects#440. A Back pressed right after a keystroke left the draft with no question:
// the draft reached the Back guard through two passive effects (the field reports dirty, the modal
// renders, and only its next effect pushed the sentinel), which a browser runs after paint, in a
// later task, so a Back processed in between found nothing to pop. The guard is armed in the commit
// of the keystroke itself. Measured without `act`, which would flush every effect and hide the gap:
// only microtasks run between the input event and the check, never a task.

afterEach(async () => {
  cleanup();
  await waitForBackGuardSettled();
});

function DraftBody() {
  const [draft, setDraft] = useState("");
  useUnsavedChanges(draft !== "");
  return (
    <textarea
      aria-label="Draft"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
    />
  );
}

function DraftModal() {
  const modal = useModalController();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal modal={modal} title="Comments">
      <DraftBody />
    </Modal>
  );
}

function typeOutsideAct(field: HTMLTextAreaElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setValue?.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

const microtasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

// NOTE: the keystroke and the check with only microtasks between them, outside `act`.
async function expectArmedRightAfterTyping(field: HTMLTextAreaElement) {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const actEnvironment = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    typeOutsideAct(field, "r");
    await microtasks();
    expect(window.history.state?.__unsavedBackGuard).toBe(true);
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
}

test("a modal's draft arms the Back guard in the keystroke's own commit, before any later task", async () => {
  window.history.replaceState(null, "");
  await act(async () => {
    render(<DraftModal />);
  });
  const field = (await screen.findByRole("textbox", {
    name: "Draft",
  })) as HTMLTextAreaElement;
  expect(window.history.state?.__unsavedBackGuard).toBeFalsy();

  await expectArmedRightAfterTyping(field);
});

test("a page form's draft arms the Back guard in the keystroke's own commit too", async () => {
  window.history.replaceState(null, "");
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/settings/profile"]}>
        <NavGuardProvider>
          <DraftBody />
        </NavGuardProvider>
      </MemoryRouter>,
    );
  });
  const field = (await screen.findByRole("textbox", {
    name: "Draft",
  })) as HTMLTextAreaElement;
  expect(window.history.state?.__unsavedBackGuard).toBeFalsy();
  await expectArmedRightAfterTyping(field);
});
