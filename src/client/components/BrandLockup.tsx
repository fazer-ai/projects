import { FazerAiWordmark } from "@/client/components/icons/FazerAiWordmark";
import { useThemedAsset } from "@/client/contexts/ThemeContext";
import { APP_BRAND, BRAND_NAME } from "@/client/lib/brand";
import { cn } from "@/client/lib/utils";

type Size = "sm" | "md" | "lg" | "xl";

// NOTE: Without APP_BRAND the brand is the fazer.ai logo the template ships, at the heights the
// pages always used. With it, the project's own mark (public/assets/logo-mark.png and its -light
// twin, drawn bare by `bun pwa:icons`), the fazer.ai wordmark, and the
// product's name under it, lined up with the wordmark's left edge. The fazer.ai symbol is left out
// there on purpose: the project's mark stands in that place, and two symbols side by side compete
// for it. Sizes go through the spacing and text scales so they follow the density setting.
const LOGO_HEIGHT: Record<Size, string> = {
  sm: "h-7",
  md: "h-8",
  lg: "h-10",
  xl: "h-20",
};

const LOCKUP: Record<
  Size,
  { mark: string; wordmark: string; name: string; gap: string }
> = {
  sm: { mark: "size-7", wordmark: "h-3", name: "text-xs", gap: "gap-2" },
  md: { mark: "size-8", wordmark: "h-3.5", name: "text-xs", gap: "gap-2.5" },
  lg: { mark: "size-12", wordmark: "h-5", name: "text-sm", gap: "gap-3" },
  xl: { mark: "size-16", wordmark: "h-7", name: "text-base", gap: "gap-4" },
};

export function BrandLockup({
  size = "sm",
  className,
  brand = APP_BRAND,
}: {
  size?: Size;
  className?: string;
  brand?: { product: string } | null;
}) {
  const logo = useThemedAsset("/assets/logo.png");
  const mark = useThemedAsset("/assets/logo-mark.png");
  if (!brand) {
    return (
      <span className={cn("flex items-center", className)}>
        <img
          src={logo.src}
          alt={BRAND_NAME}
          className={cn("w-auto", LOGO_HEIGHT[size])}
        />
      </span>
    );
  }
  const s = LOCKUP[size];
  return (
    <span className={cn("relative flex items-center", s.gap, className)}>
      <img
        src={mark.src}
        alt=""
        className={cn("max-w-none shrink-0", s.mark)}
      />
      <span className="flex flex-col items-start gap-1" aria-hidden="true">
        <FazerAiWordmark
          className={cn("w-auto text-text-primary", s.wordmark)}
        />
        <span
          className={cn("leading-none font-medium text-text-secondary", s.name)}
        >
          {brand.product}
        </span>
      </span>
      <span className="sr-only">{`${BRAND_NAME} ${brand.product}`}</span>
    </span>
  );
}
