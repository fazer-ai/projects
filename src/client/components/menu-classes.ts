// NOTE: the look of every dropdown menu (UserMenu, the compact SegmentedControl): Radix's menu with
// these classes, so a menu opened anywhere looks like the user menu.
export const menuItemCls =
  "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text-secondary outline-none transition-colors data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary";

export const menuContentCls =
  "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 z-(--z-dropdown) overflow-hidden rounded-lg border border-border-hover bg-bg-secondary p-1 shadow-lg data-[state=closed]:animate-out data-[state=open]:animate-in";
