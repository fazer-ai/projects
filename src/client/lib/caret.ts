// Where a character of a <textarea> sits on screen, relative to the textarea's own border box.
// A textarea has no API for this, so a hidden mirror <div> with the same box and typography lays
// out the same text and a marker <span> is measured at the offset (the technique of the
// `textarea-caret-position` package, reduced to what this app needs).

const MIRRORED_PROPERTIES = [
  "direction",
  "box-sizing",
  "width",
  "height",
  "overflow-x",
  "overflow-y",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-style",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "font-style",
  "font-variant",
  "font-weight",
  "font-stretch",
  "font-size",
  "font-size-adjust",
  "line-height",
  "font-family",
  "text-align",
  "text-transform",
  "text-indent",
  "text-decoration",
  "letter-spacing",
  "word-spacing",
  "tab-size",
];

export interface CaretCoordinates {
  top: number;
  left: number;
  height: number;
}

export function getCaretCoordinates(
  textarea: HTMLTextAreaElement,
  position: number,
): CaretCoordinates {
  const computed = window.getComputedStyle(textarea);
  const mirror = document.createElement("div");
  for (const property of MIRRORED_PROPERTIES) {
    mirror.style.setProperty(property, computed.getPropertyValue(property));
  }
  mirror.style.position = "absolute";
  mirror.style.visibility = "hidden";
  mirror.style.top = "0";
  mirror.style.left = "-9999px";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.overflow = "hidden";
  mirror.textContent = textarea.value.slice(0, position);
  const marker = document.createElement("span");
  // NOTE: the rest of the text, not a placeholder character, so the marker wraps exactly where the
  // real text does.
  marker.textContent = textarea.value.slice(position) || ".";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const lineHeight = Number.parseFloat(computed.lineHeight);
  const coordinates = {
    top: marker.offsetTop + (Number.parseFloat(computed.borderTopWidth) || 0),
    left:
      marker.offsetLeft + (Number.parseFloat(computed.borderLeftWidth) || 0),
    height: Number.isFinite(lineHeight)
      ? lineHeight
      : (Number.parseFloat(computed.fontSize) || 16) * 1.5,
  };
  mirror.remove();
  return coordinates;
}
