import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ModalController } from "@/client/components/Modal";
import type { ProjectNode } from "@/client/lib/projects";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { ProjectWorkflowModal } = await import(
  "@/client/components/projects/ProjectWorkflowModal"
);

function status(
  id: string,
  workflowId: string,
  name: string,
  category: string,
  isDefault = false,
) {
  return {
    id,
    workflowId,
    name,
    category,
    color: null,
    sortOrder: Number(id),
    isDefault,
    externalId: null,
  };
}

const STANDARD = {
  id: "1",
  name: "Padrão",
  isDefault: true,
  statuses: [
    status("1", "1", "A fazer", "TODO", true),
    status("2", "1", "Em progresso", "IN_PROGRESS"),
    status("3", "1", "Concluído", "DONE"),
  ],
  projectCount: 4,
  projects: [],
  canEdit: false,
};

const SALES = {
  id: "2",
  name: "Vendas",
  isDefault: false,
  statuses: [
    status("21", "2", "Contato", "TODO", true),
    status("22", "2", "Negociação", "IN_PROGRESS"),
    status("23", "2", "Ganho", "DONE"),
  ],
  projectCount: 1,
  projects: [{ id: "8", title: "Comercial" }],
  canEdit: true,
};

const project = { id: "8", title: "Comercial", workflowId: "1" } as ProjectNode;

const controller: ModalController<ProjectNode> = {
  isOpen: true,
  payload: project,
  open: () => {},
  close: () => {},
};

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function open(routes: Parameters<typeof installFakeApi>[0]) {
  const api = installFakeApi({
    "GET /api/v1/workflows": () => ({ data: [STANDARD, SALES] }),
    ...routes,
  });
  restore = api.restore;
  let changed = 0;
  render(
    <TooltipPrimitive.Provider>
      <ProjectWorkflowModal
        modal={controller}
        onChanged={() => {
          changed += 1;
        }}
      />
    </TooltipPrimitive.Provider>,
  );
  return { api, changed: () => changed };
}

describe("a project's statuses", () => {
  test("choosing another workflow shows the tasks that change status before anything is written, and applying writes it", async () => {
    const puts: FakeCall[] = [];
    const { changed } = open({
      "PUT /api/v1/projects/:id/workflow": (call) => {
        puts.push(call);
        const body = call.body as { dryRun: boolean };
        return {
          projectId: "8",
          workflowId: "2",
          applied: !body.dryRun,
          remap: [
            {
              from: { id: "2", name: "Em progresso", category: "IN_PROGRESS" },
              to: { id: "22", name: "Negociação", category: "IN_PROGRESS" },
              tasks: 3,
            },
          ],
        };
      },
    });
    const select = (await screen.findByLabelText(
      /Workflow this project uses/,
    )) as HTMLSelectElement;
    expect(select.value).toBe("1");
    fireEvent.change(select, { target: { value: "2" } });
    expect(
      await screen.findByText("Em progresso → Negociação (3)"),
    ).toBeInTheDocument();
    expect(
      puts.map((call) => (call.body as { dryRun: boolean }).dryRun),
    ).toEqual([true]);
    fireEvent.click(screen.getByRole("button", { name: /Use this workflow/ }));
    await waitFor(() => expect(changed()).toBe(1));
    expect(
      puts.map((call) => (call.body as { dryRun: boolean }).dryRun),
    ).toEqual([true, false]);
    expect(puts[1]?.headers["idempotency-key"]).toBeTruthy();
  });

  test("while the workflows load, the dialog holds the shape of the loaded screen, so its top edge is pinned near where it ends", async () => {
    open({});
    const status = screen.getByRole("status");
    expect(
      status.querySelectorAll('[aria-hidden="true"]').length,
    ).toBeGreaterThanOrEqual(2 + 2 + STANDARD.statuses.length * 2);
    expect(await screen.findByText(/Duplicate it to edit/)).toBeInTheDocument();
  });

  test("a workflow the reader may not change shows its statuses read-only, with the way to edit a copy", async () => {
    open({});
    expect(await screen.findByText(/Duplicate it to edit/)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Em progresso")).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Save statuses/ })).toBeNull();
  });

  test("on a workflow the reader may change, the statuses are edited and saved as one list", async () => {
    const saved: FakeCall[] = [];
    const onSales = { ...project, workflowId: "2" } as ProjectNode;
    const api = installFakeApi({
      "GET /api/v1/workflows": () => ({ data: [STANDARD, SALES] }),
      "PUT /api/v1/workflows/:id/statuses": (call) => {
        saved.push(call);
        return SALES;
      },
    });
    restore = api.restore;
    render(
      <TooltipPrimitive.Provider>
        <ProjectWorkflowModal
          modal={{ ...controller, payload: onSales }}
          onChanged={() => {}}
        />
      </TooltipPrimitive.Provider>,
    );
    const name = await screen.findByDisplayValue("Negociação");
    fireEvent.change(name, { target: { value: "Proposta" } });
    fireEvent.click(screen.getByRole("button", { name: /Add status/ }));
    fireEvent.click(screen.getByRole("button", { name: /Save statuses/ }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.path).toBe("/api/v1/workflows/2/statuses");
    expect(
      ((saved[0] as FakeCall).body as Array<{ id?: string; name: string }>).map(
        (s) => [s.id, s.name],
      ),
    ).toEqual([
      ["21", "Contato"],
      ["22", "Proposta"],
      ["23", "Ganho"],
      [undefined, "New status"],
    ]);
  });

  // NOTE: Codex r1 on #580: a late answer to an earlier choice is dropped, so the plan on screen is
  // the one "Use this workflow" applies.
  test("a preview answered after another workflow was chosen is not shown", async () => {
    const THIRD = { ...SALES, id: "3", name: "Suporte", projects: [] };
    let releaseFirst: () => void = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstAnswered = false;
    open({
      "GET /api/v1/workflows": () => ({ data: [STANDARD, SALES, THIRD] }),
      "PUT /api/v1/projects/:id/workflow": async (call) => {
        const body = call.body as { workflowId: string };
        if (body.workflowId === "2") {
          await first;
          firstAnswered = true;
        }
        const name = body.workflowId === "2" ? "Negociação" : "Atendimento";
        return {
          projectId: "8",
          workflowId: body.workflowId,
          applied: false,
          remap: [
            {
              from: { id: "2", name: "Em progresso", category: "IN_PROGRESS" },
              to: { id: "99", name, category: "IN_PROGRESS" },
              tasks: 1,
            },
          ],
        };
      },
    });
    const select = (await screen.findByLabelText(
      /Workflow this project uses/,
    )) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "2" } });
    fireEvent.change(select, { target: { value: "3" } });
    expect(
      await screen.findByText("Em progresso → Atendimento (1)"),
    ).toBeInTheDocument();
    releaseFirst();
    await waitFor(() => expect(firstAnswered).toBe(true));
    await act(async () => {});
    expect(screen.queryByText("Em progresso → Negociação (1)")).toBeNull();
  });

  test("a copy whose assignment failed is assigned on retry, not created again, and a long name fits the limit", async () => {
    const created: FakeCall[] = [];
    let assignments = 0;
    const longName = "x".repeat(100);
    open({
      "GET /api/v1/workflows": () => ({
        data: [{ ...STANDARD, name: longName }, SALES],
      }),
      "POST /api/v1/workflows": (call) => {
        created.push(call);
        return reply(201, { ...SALES, id: "7", name: "copy" });
      },
      "PUT /api/v1/projects/:id/workflow": () => {
        assignments += 1;
        if (assignments === 1) return reply(500, { error: "boom" });
        return { projectId: "8", workflowId: "7", applied: true, remap: [] };
      },
    });
    const duplicate = await screen.findByRole("button", {
      name: /Duplicate to edit/,
    });
    fireEvent.click(duplicate);
    await waitFor(() => expect(assignments).toBe(1));
    await waitFor(() => expect(duplicate).not.toBeDisabled());
    fireEvent.click(duplicate);
    await waitFor(() => expect(assignments).toBe(2));
    expect(created).toHaveLength(1);
    expect(
      ((created[0] as FakeCall).body as { name: string }).name.length,
    ).toBeLessThanOrEqual(100);
  });

  test("while the statuses have unsaved edits, the workflow cannot be changed or duplicated until they are discarded", async () => {
    const onSales = { ...project, workflowId: "2" } as ProjectNode;
    const api = installFakeApi({
      "GET /api/v1/workflows": () => ({ data: [STANDARD, SALES] }),
    });
    restore = api.restore;
    render(
      <TooltipPrimitive.Provider>
        <ProjectWorkflowModal
          modal={{ ...controller, payload: onSales }}
          onChanged={() => {}}
        />
      </TooltipPrimitive.Provider>,
    );
    const name = await screen.findByDisplayValue("Negociação");
    fireEvent.change(name, { target: { value: "Proposta" } });
    expect(screen.getByLabelText(/Workflow this project uses/)).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Duplicate to edit/ }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Discard changes/ }));
    expect(screen.getByDisplayValue("Negociação")).toBeInTheDocument();
    expect(
      screen.getByLabelText(/Workflow this project uses/),
    ).not.toBeDisabled();
  });

  test("a retry after the reload of an applied workflow failed keeps the form locked while it runs, then loads the workflow just applied", async () => {
    let lists = 0;
    let answerRetry: () => void = () => {};
    const retried = new Promise<void>((resolve) => {
      answerRetry = resolve;
    });
    let onSales = false;
    open({
      "GET /api/v1/workflows": async () => {
        lists += 1;
        if (lists === 2) return reply(500, { error: "boom" });
        if (lists === 3) await retried;
        return { data: [STANDARD, SALES] };
      },
      "PUT /api/v1/projects/:id/workflow": (call) => {
        const body = call.body as { dryRun: boolean };
        if (!body.dryRun) onSales = true;
        return {
          projectId: "8",
          workflowId: "2",
          applied: !body.dryRun,
          remap: [],
        };
      },
    });
    const select = (await screen.findByLabelText(
      /Workflow this project uses/,
    )) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "2" } });
    fireEvent.click(
      await screen.findByRole("button", { name: /Use this workflow/ }),
    );
    await waitFor(() => expect(onSales).toBe(true));
    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));
    await waitFor(() => expect(lists).toBe(3));
    for (const field of screen.queryAllByLabelText(/Status name/)) {
      expect(field).toBeDisabled();
    }
    answerRetry();
    expect(await screen.findByDisplayValue("Negociação")).toBeInTheDocument();
    expect(
      (screen.getByLabelText(/Workflow this project uses/) as HTMLSelectElement)
        .value,
    ).toBe("2");
  });

  test("a workflow previewed is not applied while the statuses on screen have unsaved edits", async () => {
    const onSales = { ...project, workflowId: "2" } as ProjectNode;
    const api = installFakeApi({
      "GET /api/v1/workflows": () => ({ data: [STANDARD, SALES] }),
      "PUT /api/v1/projects/:id/workflow": () => ({
        projectId: "8",
        workflowId: "1",
        applied: false,
        remap: [],
      }),
    });
    restore = api.restore;
    render(
      <TooltipPrimitive.Provider>
        <ProjectWorkflowModal
          modal={{ ...controller, payload: onSales }}
          onChanged={() => {}}
        />
      </TooltipPrimitive.Provider>,
    );
    const select = (await screen.findByLabelText(
      /Workflow this project uses/,
    )) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "1" } });
    const apply = await screen.findByRole("button", {
      name: /Use this workflow/,
    });
    // NOTE: fazer-ai/projects#1343 (Codex r4 on #1344). Nothing that moves is an empty state, with no
    // empty list under it.
    const none = screen.getByText("No task changes status");
    expectEmptyState(none, "inline");
    expect(none.closest('[role="status"]')?.querySelector("ul")).toBeNull();
    fireEvent.change(screen.getByDisplayValue("Negociação"), {
      target: { value: "Proposta" },
    });
    expect(apply).toBeDisabled();
  });

  test("a rename that committed before the statuses failed is the new baseline, so only the statuses stay unsaved", async () => {
    const onSales = { ...project, workflowId: "2" } as ProjectNode;
    const api = installFakeApi({
      "GET /api/v1/workflows": () => ({ data: [STANDARD, SALES] }),
      "PATCH /api/v1/workflows/:id": () => ({ ...SALES, name: "Vendas B2B" }),
      "PUT /api/v1/workflows/:id/statuses": () =>
        reply(422, { error: "status in use" }),
    });
    restore = api.restore;
    render(
      <TooltipPrimitive.Provider>
        <ProjectWorkflowModal
          modal={{ ...controller, payload: onSales }}
          onChanged={() => {}}
        />
      </TooltipPrimitive.Provider>,
    );
    fireEvent.change(await screen.findByDisplayValue("Vendas"), {
      target: { value: "Vendas B2B" },
    });
    fireEvent.change(screen.getByDisplayValue("Negociação"), {
      target: { value: "Proposta" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save statuses/ }));
    expect(await screen.findByText("status in use")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Discard changes/ }));
    expect(screen.getByDisplayValue("Vendas B2B")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Negociação")).toBeInTheDocument();
  });

  test("a saved list is the baseline even when the reload after it fails, so the created status keeps its id", async () => {
    const onSales = { ...project, workflowId: "2" } as ProjectNode;
    let lists = 0;
    const withNew = {
      ...SALES,
      statuses: [...SALES.statuses, status("24", "2", "New status", "TODO")],
    };
    const api = installFakeApi({
      "GET /api/v1/workflows": () => {
        lists += 1;
        if (lists === 2) return reply(500, { error: "boom" });
        return { data: [STANDARD, SALES] };
      },
      "PUT /api/v1/workflows/:id/statuses": () => withNew,
    });
    restore = api.restore;
    render(
      <TooltipPrimitive.Provider>
        <ProjectWorkflowModal
          modal={{ ...controller, payload: onSales }}
          onChanged={() => {}}
        />
      </TooltipPrimitive.Provider>,
    );
    await screen.findByDisplayValue("Negociação");
    fireEvent.click(screen.getByRole("button", { name: /Add status/ }));
    fireEvent.click(screen.getByRole("button", { name: /Save statuses/ }));
    await screen.findByRole("button", { name: /Retry/ });
    expect(
      screen.getByRole("button", { name: /Save statuses/ }),
    ).toBeDisabled();
  });
});
