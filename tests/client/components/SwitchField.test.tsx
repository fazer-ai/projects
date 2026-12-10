/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Switch } from "@/client/components/Switch";
import { SwitchField } from "@/client/components/SwitchField";

describe("Switch", () => {
  afterEach(() => {
    cleanup();
  });

  test("exposes the switch role and its state", () => {
    render(
      <Switch checked onCheckedChange={() => undefined} aria-label="Notify" />,
    );

    const control = screen.getByRole("switch", { name: "Notify" });
    expect(control).toHaveAttribute("aria-checked", "true");
  });

  test("reports the flipped value, not the current one", () => {
    const seen: boolean[] = [];
    const { rerender } = render(
      <Switch
        checked={false}
        onCheckedChange={(next) => seen.push(next)}
        aria-label="Notify"
      />,
    );

    fireEvent.click(screen.getByRole("switch"));
    expect(seen).toEqual([true]);

    rerender(
      <Switch
        checked
        onCheckedChange={(next) => seen.push(next)}
        aria-label="Notify"
      />,
    );
    fireEvent.click(screen.getByRole("switch"));
    expect(seen).toEqual([true, false]);
  });

  test("a disabled switch does not report", () => {
    const seen: boolean[] = [];
    render(
      <Switch
        checked={false}
        disabled
        onCheckedChange={(next) => seen.push(next)}
        aria-label="Notify"
      />,
    );

    fireEvent.click(screen.getByRole("switch"));

    expect(seen).toEqual([]);
  });
});

describe("SwitchField", () => {
  afterEach(() => {
    cleanup();
  });

  test("the label names the switch", () => {
    render(
      <SwitchField
        checked={false}
        onCheckedChange={() => undefined}
        label="Email me on failures"
      />,
    );

    expect(
      screen.getByRole("switch", { name: "Email me on failures" }),
    ).toBeInTheDocument();
  });

  // The whole point of the htmlFor association: a <button> is a labelable
  // element, so the label's click forwards to the switch.
  test("clicking the label toggles the switch", () => {
    const seen: boolean[] = [];
    render(
      <SwitchField
        checked={false}
        onCheckedChange={(next) => seen.push(next)}
        label="Email me on failures"
      />,
    );

    fireEvent.click(screen.getByText("Email me on failures"));

    expect(seen).toEqual([true]);
  });

  test("the label only advertises a pointer while it is clickable", () => {
    const { rerender } = render(
      <SwitchField
        checked={false}
        onCheckedChange={() => undefined}
        label="Email me on failures"
      />,
    );
    expect(screen.getByText("Email me on failures")).toHaveAttribute(
      "data-clickable",
      "true",
    );

    rerender(
      <SwitchField
        checked={false}
        disabled
        onCheckedChange={() => undefined}
        label="Email me on failures"
      />,
    );
    expect(screen.getByText("Email me on failures")).not.toHaveAttribute(
      "data-clickable",
    );
  });
});
