// NOTE: fazer-ai/projects#1112, the screens with sections (SectionNav.tsx) pick their layout from
// their own width, which happy-dom reports as 0. This gives every element the width asked for until
// the returned function puts the real property back: 1024 for the wide layout, 390 for the narrow
// one.
export function setSectionsWidth(px: number) {
  const proto = HTMLElement.prototype;
  const had = Object.getOwnPropertyDescriptor(proto, "clientWidth");
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get: () => px,
  });
  return () => {
    if (had) Object.defineProperty(proto, "clientWidth", had);
    else delete (proto as { clientWidth?: number }).clientWidth;
  };
}
