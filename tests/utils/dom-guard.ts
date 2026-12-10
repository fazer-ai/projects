import { afterEach } from "bun:test";
import { relative } from "node:path";

// NOTE: fazer-ai/projects#151. Bun runs the whole unit suite in one process sharing one happy-dom
// window, so a stand-in a test puts on a DOM prototype (a width happy-dom does not lay out, a
// `getBoundingClientRect`) and does not put back reaches every file after it. ProjectPage.test.tsx
// deleted its `clientWidth` stand-in, and with it happy-dom's own getter, which lives on
// HTMLElement.prototype: the Gantt read `undefined` for its width and failed on 8 of 15 seeds,
// naming nothing. Checked after every test, once the file's own `afterEach` ran: a prototype left
// changed is put back and fails the test that left it, naming the file and the property.
const WATCHED = [
  ["Node", Node.prototype],
  ["Element", Element.prototype],
  ["HTMLElement", HTMLElement.prototype],
] as const;

function sameDescriptor(
  a: PropertyDescriptor | undefined,
  b: PropertyDescriptor | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.value === b.value &&
    a.get === b.get &&
    a.set === b.set &&
    a.writable === b.writable &&
    a.enumerable === b.enumerable &&
    a.configurable === b.configurable
  );
}

// NOTE: Called from the preload, after happy-dom is registered and the preload's own additions
// (`Bun.inspect.custom` on Node.prototype) are in place, so those are part of what is kept.
export function guardDomPrototypes(): void {
  const snapshot = WATCHED.map(
    ([name, prototype]) =>
      [
        name,
        prototype,
        new Map(
          Reflect.ownKeys(prototype).map((key) => [
            key,
            Object.getOwnPropertyDescriptor(prototype, key),
          ]),
        ),
      ] as const,
  );
  afterEach(() => {
    const changed: string[] = [];
    for (const [name, prototype, original] of snapshot) {
      const keys = new Set([...original.keys(), ...Reflect.ownKeys(prototype)]);
      for (const key of keys) {
        const before = original.get(key);
        if (
          sameDescriptor(
            before,
            Object.getOwnPropertyDescriptor(prototype, key),
          )
        )
          continue;
        changed.push(`${name}.prototype.${String(key)}`);
        if (before) Object.defineProperty(prototype, key, before);
        else Reflect.deleteProperty(prototype, key);
      }
    }
    if (changed.length > 0) {
      throw new Error(
        `${relative(process.cwd(), Bun.main)} left ${changed.join(", ")} changed after its test, which every later test file would see. Keep the original descriptor (Object.getOwnPropertyDescriptor) and define it back when the test ends; never delete a stand-in, since happy-dom may define the real one on that same prototype.`,
      );
    }
  });
}
