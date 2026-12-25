import { waitFor } from "@testing-library/react";

/** A toast as one line: its message and, after a space, its description. */
export const toastText = (toast: Element) =>
  [...(toast.querySelector(":scope > div > div")?.children ?? [])]
    .map((part) => part.textContent)
    .join(" ");

const onScreen = () => [
  ...document.querySelectorAll<HTMLElement>("li[data-toast-key]"),
];

export const toastTexts = () => onScreen().map(toastText);

/** The toast that reads `expected`, once it is on screen. */
export function findToast(expected: string | RegExp): Promise<HTMLElement> {
  return waitFor(() => {
    const found = onScreen().find((toast) =>
      typeof expected === "string"
        ? toastText(toast) === expected
        : expected.test(toastText(toast)),
    );
    if (!found) {
      throw new Error(
        `no toast reads ${expected}; on screen: ${JSON.stringify(toastTexts())}`,
      );
    }
    return found;
  });
}
