// NOTE: The project's own branding, off in the template. Left null, the app shows the fazer.ai
// logo and favicons it ships with. Set it once the project has its own mark (scripts/pwa/glyph.svg,
// optionally scripts/pwa/icon-source.png) and run `bun pwa:icons`: the favicons, the sidebar mark
// and the install icons are then generated from those sources, and the brand becomes the lockup
// in BrandLockup.tsx, the project's mark beside the fazer.ai wordmark with `product` under it.
// `product` stays lowercase, like the brand.
export const APP_BRAND: { product: string } | null = { product: "projects" };

export const BRAND_NAME = "fazer.ai";

// NOTE: the name the template carries in the credit on the About page (Settings > About), the
// only place it is read from. The `generator` meta in public/index.html spells it out by hand,
// since a static HTML file cannot import it: change both together.
export const TEMPLATE_NAME = "fazer.ai fullstack";
