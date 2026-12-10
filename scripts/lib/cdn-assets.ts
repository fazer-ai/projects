// NOTE: The @font-face rules live in a <style> in public/index.html rather than in
// index.css, because Bun's CSS bundler rewrites every url() it can resolve into a
// base64 data: URI (see the comment in that file). The same placement means Bun's
// `publicPath` never sees those URLs either, so they stay root-relative and are
// fetched from the application origin — while every bundler-emitted asset moves to
// BUN_PUBLIC_CDN_URL. The font files themselves are already on the CDN, since the
// release workflow uploads all of dist/. These helpers point the references there
// too, rather than leaving them as the one exception.
const ROOT_RELATIVE_ASSET_URL = /url\((["']?)\/assets\//g;
const ANY_URL = /url\(\s*(["']?)([^"')]+)\1\s*\)/g;

export function rewriteAssetUrlsForCdn(
  html: string,
  cdnUrl: string,
): { html: string; rewritten: number } {
  const trimmed = cdnUrl.replace(/\/$/, "");
  if (!trimmed) return { html, rewritten: 0 };

  let rewritten = 0;
  const out = html.replace(ROOT_RELATIVE_ASSET_URL, (_match, quote: string) => {
    rewritten += 1;
    return `url(${quote}${trimmed}/assets/`;
  });
  return { html: out, rewritten };
}

// NOTE: The check that makes the rewrite trustworthy. Counting what the rewrite
// itself matched proves nothing — it would agree with itself while a url() written
// in some other shape stayed on the application origin. This looks for what is
// LEFT: any url() in the document that is not absolute and not a data: URI is one
// the CDN rewrite did not reach.
export function findNonAbsoluteUrls(html: string): string[] {
  return [...html.matchAll(ANY_URL)]
    .map((match) => match[2] ?? "")
    .filter((url) => url !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(url));
}
