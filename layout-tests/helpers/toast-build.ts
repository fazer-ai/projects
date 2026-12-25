import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";

// NOTE: run as a child of toast.test.ts, away from the test process and its happy-dom globals.
// Prints the bundle as JSON, so nothing is written to disk.
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "toast-entry.tsx")],
  target: "browser",
  env: "BUN_PUBLIC_*",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [tailwind],
});
const textOf = async (extension: string) => {
  const file = built.outputs.find((output) => output.path.endsWith(extension));
  if (!file) throw new Error(`no ${extension} in the toast bundle`);
  return file.text();
};
console.log(
  JSON.stringify({ js: await textOf(".js"), css: await textOf(".css") }),
);
