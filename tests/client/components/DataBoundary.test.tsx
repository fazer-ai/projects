/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DataBoundary } from "@/client/components/DataBoundary";
import { expectEmptyState } from "@/tests/utils/empty-state";

describe("DataBoundary", () => {
  afterEach(() => {
    cleanup();
  });

  test("renders children when there is data", () => {
    render(
      <DataBoundary loading={false}>
        <p>the content</p>
      </DataBoundary>,
    );

    expect(screen.getByText("the content")).toBeInTheDocument();
  });

  test("loading wins over every other branch", () => {
    render(
      <DataBoundary loading error isEmpty>
        <p>the content</p>
      </DataBoundary>,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByText("the content")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("announces the loading state to screen readers", () => {
    render(
      <DataBoundary loading>
        <p>the content</p>
      </DataBoundary>,
    );

    // The skeleton itself is aria-hidden, so the region needs its own label.
    expect(screen.getByRole("status")).toHaveTextContent("Loading...");
  });

  test("a caller-supplied skeleton replaces the default one", () => {
    render(
      <DataBoundary loading skeleton={<p>bespoke skeleton</p>}>
        <p>the content</p>
      </DataBoundary>,
    );

    expect(screen.getByText("bespoke skeleton")).toBeInTheDocument();
  });

  test("error beats empty, and shows the caller's label", () => {
    render(
      <DataBoundary
        loading={false}
        error
        isEmpty
        errorLabel="Could not load users."
      >
        <p>the content</p>
      </DataBoundary>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load users.",
    );
    expect(screen.queryByText("the content")).not.toBeInTheDocument();
  });

  test("429 replaces the generic copy with the rate-limit hint", () => {
    render(
      <DataBoundary
        loading={false}
        error
        errorStatus={429}
        errorLabel="Could not load users."
      >
        <p>the content</p>
      </DataBoundary>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/Too many requests/);
  });

  test("the retry button is only rendered when onRetry is given", () => {
    let retries = 0;

    const { rerender } = render(
      <DataBoundary loading={false} error>
        <p>the content</p>
      </DataBoundary>,
    );
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();

    rerender(
      <DataBoundary
        loading={false}
        error
        onRetry={() => {
          retries += 1;
        }}
      >
        <p>the content</p>
      </DataBoundary>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(retries).toBe(1);
  });

  // NOTE: Codex r2 on #247. A retry the caller shows in place of the error (no skeleton, the size
  // stays) keeps the error on screen with its Retry busy and disabled, so a second click is nothing.
  test("while retrying, the error stays with Retry busy and disabled", () => {
    let retries = 0;
    render(
      <DataBoundary
        loading={false}
        error
        retrying
        onRetry={() => {
          retries += 1;
        }}
      >
        <p>the content</p>
      </DataBoundary>,
    );
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute("aria-busy", "true");
    fireEvent.click(retry);
    expect(retries).toBe(0);
  });

  test("empty falls back to a muted line, or renders the given slot", () => {
    const { rerender } = render(
      <DataBoundary loading={false} isEmpty>
        <p>the content</p>
      </DataBoundary>,
    );
    expectEmptyState(screen.getByText("Nothing here yet"));

    rerender(
      <DataBoundary loading={false} isEmpty empty={<p>no users yet</p>}>
        <p>the content</p>
      </DataBoundary>,
    );
    expect(screen.getByText("no users yet")).toBeInTheDocument();
    expect(screen.queryByText("Nothing here yet")).not.toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1659.
  test("a null empty slot draws nothing, not even its card", () => {
    const { container } = render(
      <DataBoundary loading={false} error={false} isEmpty empty={null}>
        <p>rows</p>
      </DataBoundary>,
    );
    expect(container.childElementCount).toBe(0);
  });
});
