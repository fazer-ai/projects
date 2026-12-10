/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FormField } from "@/client/components/FormField";
import { Select } from "@/client/components/Select";

describe("FormField", () => {
  afterEach(() => {
    cleanup();
  });

  test("labels the control it wraps", () => {
    render(
      <FormField label="Billing period">
        <Select>
          <option value="monthly">Monthly</option>
        </Select>
      </FormField>,
    );

    expect(
      screen.getByRole("combobox", { name: "Billing period" }),
    ).toBeInTheDocument();
  });

  // NOTE: happy-dom forwards a label click through `htmlFor` (see the
  // SwitchField suite) but not through an implicit wrapping label, so what is
  // asserted here is the structure a real browser acts on: the control lives
  // inside the <label>.
  test("wraps the control in the label element", () => {
    render(
      <FormField label="Billing period">
        <Select>
          <option value="monthly">Monthly</option>
        </Select>
      </FormField>,
    );

    const label = screen.getByText("Billing period").closest("label");
    expect(label).not.toBeNull();
    expect(label).toContainElement(screen.getByRole("combobox"));
  });

  test("the error replaces the helper text", () => {
    const { rerender } = render(
      <FormField label="Name" helperText="As it appears on the invoice">
        <input />
      </FormField>,
    );
    expect(
      screen.getByText("As it appears on the invoice"),
    ).toBeInTheDocument();

    rerender(
      <FormField
        label="Name"
        helperText="As it appears on the invoice"
        error="Required"
      >
        <input />
      </FormField>,
    );
    expect(screen.getByText("Required")).toBeInTheDocument();
    expect(
      screen.queryByText("As it appears on the invoice"),
    ).not.toBeInTheDocument();
  });

  // The reason `group` exists: a <label> forwards its click to the first
  // focusable descendant, which for a field full of buttons is the first button.
  test("group renders a labelled group instead of a label", () => {
    let clicks = 0;
    render(
      <FormField label="Members" group>
        <button
          type="button"
          onClick={() => {
            clicks += 1;
          }}
        >
          Add
        </button>
      </FormField>,
    );

    const group = screen.getByRole("group", { name: "Members" });
    expect(group).toBeInTheDocument();

    fireEvent.click(screen.getByText("Members"));
    expect(clicks).toBe(0);
  });

  test("the required marker is decorative, and the control carries the state", () => {
    render(
      <FormField label="Name" required>
        <Select>
          <option value="monthly">Monthly</option>
        </Select>
      </FormField>,
    );

    const marker = screen.getByText("*");
    expect(marker).toHaveAttribute("aria-hidden", "true");
    // The asterisk is aria-hidden, so the requirement only exists if it reached
    // the control: an aria-hidden glyph announces nothing and native validation
    // would happily accept an empty value.
    expect(screen.getByRole("combobox")).toBeRequired();
  });

  // The reason the message renders outside the <label>: the accessible-name
  // algorithm walks the whole label subtree, so a message inside it becomes part
  // of the control's NAME instead of its description.
  test("the message describes the control without renaming it", () => {
    const { rerender } = render(
      <FormField label="Billing period" helperText="Monthly or yearly">
        <Select>
          <option value="monthly">Monthly</option>
        </Select>
      </FormField>,
    );

    const select = screen.getByRole("combobox");
    expect(select).toHaveAccessibleName("Billing period");
    expect(select).toHaveAccessibleDescription("Monthly or yearly");

    rerender(
      <FormField
        label="Billing period"
        helperText="Monthly or yearly"
        error="Pick a valid option."
      >
        <Select>
          <option value="monthly">Monthly</option>
        </Select>
      </FormField>,
    );

    // A validation update swaps the description; the name is untouched.
    expect(select).toHaveAccessibleName("Billing period");
    expect(select).toHaveAccessibleDescription("Pick a valid option.");
    expect(select).toHaveAttribute("aria-invalid", "true");
  });

  test("the control keeps its own message alongside the field's", () => {
    render(
      <FormField label="Billing period" error="Pick a valid option.">
        <Select helperText="Changes apply next cycle">
          <option value="monthly">Monthly</option>
        </Select>
      </FormField>,
    );

    const select = screen.getByRole("combobox");
    // aria-describedby is an id LIST: neither message overwrites the other.
    expect(select).toHaveAccessibleDescription(
      "Pick a valid option. Changes apply next cycle",
    );
    // A message the CONTROL renders is inside the label (the control is), so the
    // name has to be pinned to the label text or it swallows that message too.
    expect(select).toHaveAccessibleName("Billing period");
  });

  test("a caller's own aria-describedby composes, it does not replace", () => {
    render(
      <>
        <FormField label="Bio" error="Too long.">
          <Select aria-describedby="counter" helperText="Markdown is fine">
            <option value="a">A</option>
          </Select>
        </FormField>
        <span id="counter">280 characters left</span>
      </>,
    );

    // The caller's id lands last on the element via the props spread, so it has
    // to be merged in rather than left to overwrite the composed list.
    expect(screen.getByRole("combobox")).toHaveAccessibleDescription(
      "Too long. Markdown is fine 280 characters left",
    );
  });

  // Everything the field computes is written before the control's `{...props}`
  // spread, so a caller passing the same attribute would otherwise silently win.
  test("a caller cannot drop the field's label or its error state", () => {
    render(
      <>
        <FormField label="Amount" error="Too low.">
          <Select aria-labelledby="unit" aria-invalid={false}>
            <option value="a">A</option>
          </Select>
        </FormField>
        <span id="unit">USD</span>
      </>,
    );

    const select = screen.getByRole("combobox");
    // The caller adds to the name, it does not replace the visible label.
    expect(select).toHaveAccessibleName("Amount USD");
    // A rendered error message outranks the caller's aria-invalid={false}.
    expect(select).toHaveAttribute("aria-invalid", "true");
  });

  // A native control cannot read the context, so without the injection below the
  // message would be announced nowhere (it renders outside the label) and the
  // required/invalid state would be pixels only.
  test("a native control passed directly still gets the wiring", () => {
    render(
      <FormField label="Name" error="Required." required>
        <input aria-describedby="counter" />
      </FormField>,
    );

    const input = screen.getByRole("textbox");
    expect(input).toHaveAccessibleName("Name");
    expect(input).toHaveAccessibleDescription("Required.");
    expect(input).toBeRequired();
    expect(input).toHaveAttribute("aria-invalid", "true");
    // The element's own value is kept alongside the field's.
    expect(input.getAttribute("aria-describedby")).toContain("counter");
  });

  // `required` on a <div> is an invalid DOM attribute, and a wrapper is the
  // `group` case anyway.
  test("a non-control child is left alone", () => {
    render(
      <FormField label="Members" required group>
        <div data-testid="wrapper">
          <button type="button">Add</button>
        </div>
      </FormField>,
    );

    const wrapper = screen.getByTestId("wrapper");
    expect(wrapper).not.toHaveAttribute("required");
    expect(wrapper).not.toHaveAttribute("aria-labelledby");
  });

  test("group describes the whole group, not a control inside it", () => {
    render(
      <FormField label="Members" helperText="At least one" group>
        <Select>
          <option value="a">A</option>
        </Select>
      </FormField>,
    );

    expect(
      screen.getByRole("group", { name: "Members" }),
    ).toHaveAccessibleDescription("At least one");
    // Not handed down as well, or the message would be announced twice.
    expect(screen.getByRole("combobox")).not.toHaveAttribute(
      "aria-describedby",
    );
  });
});
