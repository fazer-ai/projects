import { act } from "react";
import { createRoot } from "react-dom/client";

// NOTE: fazer-ai/projects#548. React's `onSelect` keeps whether the mouse is pressed in a variable of
// react-dom, for the whole process: a `mousedown` sets it, only a `mouseup` (or a `dragend` or a
// `contextmenu`) clears it, and while it is set no `onSelect` fires anywhere. A test that ended on a
// `mouseDown` with no `mouseUp` (a Radix menu opened with `pointerDown`/`mouseDown` alone) left every
// later test without one. React hears events through the root it listens on, so a root made for the
// purpose hears one `mouseup` and goes; it renders nothing. Its unmount runs inside `act`, since the
// preload sets the act environment and an unmount outside it warns after every test.
export function releaseMouse() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  container.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  act(() => root.unmount());
  container.remove();
}
