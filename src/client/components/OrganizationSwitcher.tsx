import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Building2, Check, ChevronsUpDown, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { CreateOrganizationModal } from "@/client/components/CreateOrganizationModal";
import { useModalController } from "@/client/components/Modal";
import { usePortalContainer } from "@/client/components/PortalContainer";
import {
  menuContentCls,
  menuItemCls,
} from "@/client/components/projects/ProjectMenu";
import { useAuth } from "@/client/contexts/AuthContext";
import { appHref } from "@/client/lib/pageOrganization";
import { cn } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 10). Which organization the page is in,
// and the others the person is in. Drawn only for a person in more than one: with one there is
// nothing to switch to. Switching is a full navigation to the other organization's address, so no
// screen, cache or socket of this one is carried into it. With `ORGANIZATIONS_MODE=multi`
// (fazer-ai/projects#651) it is drawn for everyone, since it is also where "New organization" is.
export function OrganizationSwitcher({
  collapsed = false,
}: {
  collapsed?: boolean;
}) {
  const { t } = useTranslation();
  const {
    organization,
    organizations = [],
    organizationCreation = false,
  } = useAuth();
  const portalContainer = usePortalContainer();
  const create = useModalController<void>();
  const modal = <CreateOrganizationModal modal={create} />;
  if (!organization || (organizations.length < 2 && !organizationCreation))
    return modal;
  const current = organizations.find((item) => item.id === organization.id);
  const label = current?.name ?? organization.slug;
  return (
    <>
      <DropdownMenuPrimitive.Root>
        <DropdownMenuPrimitive.Trigger
          aria-label={t(
            "organizations.switcher.label",
            "Organization: {{name}}",
            {
              name: label,
            },
          )}
          className={cn(
            "mx-2 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary",
            { "justify-center": collapsed },
          )}
        >
          <Building2 className="size-4 shrink-0" aria-hidden="true" />
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1 truncate text-left font-medium">
                {label}
              </span>
              <ChevronsUpDown
                className="size-3.5 shrink-0 text-text-muted"
                aria-hidden="true"
              />
            </>
          )}
        </DropdownMenuPrimitive.Trigger>
        <DropdownMenuPrimitive.Portal container={portalContainer}>
          <DropdownMenuPrimitive.Content
            align="start"
            sideOffset={4}
            className={cn(menuContentCls, "w-60")}
          >
            <DropdownMenuPrimitive.Label className="px-2 pt-1 pb-1.5 text-xs text-text-muted">
              {t("organizations.yours", "Your organizations")}
            </DropdownMenuPrimitive.Label>
            {organizations.map((item) => {
              const selected = item.id === organization.id;
              return (
                <DropdownMenuPrimitive.Item
                  key={item.id}
                  className={menuItemCls}
                  onSelect={() => {
                    if (!selected)
                      window.location.assign(appHref("/", item.slug));
                  }}
                  aria-current={selected ? "true" : undefined}
                >
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                  {item.suspended && (
                    <Badge variant="warning">
                      {t("organizations.suspended.badge", "Suspended")}
                    </Badge>
                  )}
                  {selected && (
                    <Check className="size-3.5 shrink-0" aria-hidden="true" />
                  )}
                </DropdownMenuPrimitive.Item>
              );
            })}
            {organizationCreation && (
              <>
                <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
                <DropdownMenuPrimitive.Item
                  className={menuItemCls}
                  onSelect={() => create.open()}
                >
                  <Plus className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">
                    {t("organizations.new", "New organization")}
                  </span>
                </DropdownMenuPrimitive.Item>
              </>
            )}
          </DropdownMenuPrimitive.Content>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Root>
      {modal}
    </>
  );
}
