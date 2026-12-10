import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  AlignLeft,
  Archive,
  ArchiveRestore,
  Check,
  ChevronRight,
  FolderInput,
  FolderPlus,
  GitMerge,
  ListChecks,
  MoreHorizontal,
  Palette,
  Pencil,
  Smile,
  Trash2,
  Users,
} from "lucide-react";
import { type ReactNode, useRef } from "react";
import { useTranslation } from "react-i18next";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { useProjectTree } from "@/client/contexts/ProjectTreeContext";
import { useOutsideCloseFocus } from "@/client/hooks/useOutsideCloseFocus";
import {
  isDeletable,
  isInbox,
  PROJECT_COLORS,
  type ProjectNode,
} from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";
import { useProjectActions } from "./ProjectActions";
import { ProjectColorDot } from "./ProjectColorDot";

export const menuContentCls =
  "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 z-(--z-dropdown) min-w-52 overflow-hidden rounded-lg border border-border bg-bg-secondary p-1 shadow-lg data-[state=closed]:animate-out data-[state=open]:animate-in";

export const menuItemBaseCls =
  "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none transition-colors data-[disabled]:cursor-not-allowed data-[highlighted]:bg-bg-hover data-[disabled]:opacity-60";

export const menuItemCls = cn(
  menuItemBaseCls,
  "text-text-secondary data-[highlighted]:text-text-primary",
);

// NOTE: The palette as menu items, for the sidebar's "Color" submenu and the page header's dot.
export function ProjectColorItems({ node }: { node: ProjectNode }) {
  const { t } = useTranslation();
  const actions = useProjectActions();
  const current = node.color?.toLowerCase() ?? null;
  const items = [
    { value: null, label: t("projects.colors.none", "No color") },
    ...PROJECT_COLORS.map((color) => ({
      value: color.value as string | null,
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments in src/client/lib/projects.ts
      label: t(color.labelKey),
    })),
  ];
  return (
    <DropdownMenuPrimitive.RadioGroup value={current ?? "none"}>
      {items.map((item) => (
        <DropdownMenuPrimitive.RadioItem
          key={item.value ?? "none"}
          value={item.value ?? "none"}
          onSelect={() => {
            if (item.value !== current) actions.setColor(node, item.value);
          }}
          className={menuItemCls}
        >
          <ProjectColorDot color={item.value} />
          <span className="flex-1">{item.label}</span>
          <DropdownMenuPrimitive.ItemIndicator>
            <Check aria-hidden="true" className="h-3.5 w-3.5" />
          </DropdownMenuPrimitive.ItemIndicator>
        </DropdownMenuPrimitive.RadioItem>
      ))}
    </DropdownMenuPrimitive.RadioGroup>
  );
}

function Item({
  icon: Icon,
  children,
  onSelect,
  disabled,
  hint,
  danger,
}: {
  icon: typeof Pencil;
  children: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  hint?: string;
  danger?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.Item
      onSelect={onSelect}
      disabled={disabled}
      className={cn(menuItemBaseCls, {
        "text-error": !!danger && !disabled,
        "text-text-secondary data-[highlighted]:text-text-primary":
          !danger || !!disabled,
      })}
    >
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{children}</span>
        {hint && <span className="text-xs text-text-muted">{hint}</span>}
      </span>
    </DropdownMenuPrimitive.Item>
  );
}

// NOTE: Everything that can be done to one project, for the sidebar row and the page header. The
// server remains the judge (owner-only deletion, a sub-project this caller cannot see); its refusal
// comes back as a toast. `description` is the page header's (#81): the page no longer has its own
// "Add description" button or rename pencil, so the menu is where they live. In the sidebar the
// Inbox gets no menu at all: it cannot be moved, merged, archived, shared or deleted, and a menu
// holding only "rename" is not worth the button. On its own page it keeps what its header always
// offered (rename, color, description), so nothing that was reachable there goes missing.
export function ProjectMenu({
  node,
  trigger,
  align = "start",
  description,
}: {
  node: ProjectNode;
  trigger: ReactNode;
  align?: "start" | "end";
  description?: { exists: boolean; edit: () => void };
}) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  const actions = useProjectActions();
  const { nodes } = useProjectTree();
  const pendingRef = useRef<(() => void) | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsideFocus = useOutsideCloseFocus(triggerRef);
  const inbox = isInbox(node);
  if (inbox && !description) return null;
  const deletable = isDeletable(nodes, node);
  // NOTE: Most items open a modal, and a modal opened from `onSelect` races the menu's own focus
  // return: the menu unmounts after its exit animation and hands focus back to its trigger, pulling
  // it out of the modal that just opened. The action therefore runs once the menu has returned
  // focus, so the modal records the trigger as where focus goes back to when it closes.
  const later = (run: () => void) => () => {
    pendingRef.current = run;
  };

  return (
    // NOTE: not modal, so a press outside lands where it was aimed (and keeps the focus there when it
    // takes it) instead of being swallowed by the menu; see `useOutsideCloseFocus`.
    <DropdownMenuPrimitive.Root modal={false}>
      <DropdownMenuPrimitive.Trigger asChild ref={triggerRef}>
        {trigger}
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align={align}
          sideOffset={4}
          collisionPadding={8}
          className={menuContentCls}
          onPointerDownOutside={outsideFocus.onPointerDownOutside}
          onCloseAutoFocus={() => {
            outsideFocus.onCloseAutoFocus();
            const run = pendingRef.current;
            pendingRef.current = null;
            if (run) setTimeout(run, 0);
          }}
        >
          {!inbox && (
            <Item
              icon={FolderPlus}
              onSelect={later(() => actions.create(node))}
            >
              {t("projects.menu.newChild", "New sub-project")}
            </Item>
          )}
          <Item icon={Pencil} onSelect={later(() => actions.rename(node))}>
            {t("projects.menu.rename", "Rename")}
          </Item>
          {description && (
            <Item icon={AlignLeft} onSelect={later(description.edit)}>
              {description.exists
                ? t("projects.menu.editDescription", "Edit description")
                : t("projects.menu.addDescription", "Add description")}
            </Item>
          )}
          <DropdownMenuPrimitive.Sub>
            <DropdownMenuPrimitive.SubTrigger className={menuItemCls}>
              <Palette aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="flex-1">
                {t("projects.menu.color", "Color")}
              </span>
              <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
            </DropdownMenuPrimitive.SubTrigger>
            <DropdownMenuPrimitive.Portal container={portalContainer}>
              <DropdownMenuPrimitive.SubContent
                sideOffset={4}
                collisionPadding={8}
                className={cn(menuContentCls, "min-w-40")}
              >
                <ProjectColorItems node={node} />
              </DropdownMenuPrimitive.SubContent>
            </DropdownMenuPrimitive.Portal>
          </DropdownMenuPrimitive.Sub>
          <Item icon={Smile} onSelect={later(() => actions.editIcon(node))}>
            {t("projects.menu.icon", "Icon")}
          </Item>
          {/* NOTE: only who may change it is offered it (its owner, or an admin); the tree says so
              per reader in `canManage`, and the API refuses the rest with a 403 anyway. */}
          {node.canManage && !inbox && (
            <Item icon={Users} onSelect={later(() => actions.share(node))}>
              {t("projects.menu.sharing", "Privacy and members")}
            </Item>
          )}
          {node.canManage && !inbox && (
            <Item
              icon={ListChecks}
              onSelect={later(() => actions.editStatuses(node))}
            >
              {t("projects.menu.statuses", "Statuses")}
            </Item>
          )}
          {!inbox && (
            <StructureItems node={node} later={later} deletable={deletable} />
          )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

function StructureItems({
  node,
  later,
  deletable,
}: {
  node: ProjectNode;
  later: (run: () => void) => () => void;
  deletable: boolean;
}) {
  const { t } = useTranslation();
  const actions = useProjectActions();
  const archived = node.archivedAt !== null;
  return (
    <>
      <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
      <Item icon={FolderInput} onSelect={later(() => actions.move(node))}>
        {t("projects.menu.move", "Move to…")}
      </Item>
      <Item icon={GitMerge} onSelect={later(() => actions.merge(node))}>
        {t("projects.menu.merge", "Merge into…")}
      </Item>
      {archived ? (
        <Item
          icon={ArchiveRestore}
          onSelect={later(() => actions.unarchive(node))}
        >
          {t("projects.menu.unarchive", "Unarchive")}
        </Item>
      ) : (
        <Item icon={Archive} onSelect={later(() => actions.archive(node))}>
          {t("projects.menu.archive", "Archive")}
        </Item>
      )}
      {node.canManage && (
        <>
          <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
          <Item
            icon={Trash2}
            onSelect={later(() => actions.remove(node))}
            disabled={!deletable}
            hint={
              deletable
                ? undefined
                : t(
                    "projects.menu.deleteOnlyEmpty",
                    "Only an empty project, with no tasks or sub-projects",
                  )
            }
            danger
          >
            {t("projects.menu.delete", "Delete")}
          </Item>
        </>
      )}
    </>
  );
}

export function ProjectMenuButton({
  node,
  className,
  align,
  description,
}: {
  node: ProjectNode;
  className?: string;
  align?: "start" | "end";
  description?: { exists: boolean; edit: () => void };
}) {
  const { t } = useTranslation();
  return (
    <ProjectMenu
      node={node}
      align={align}
      description={description}
      trigger={
        <button
          type="button"
          aria-label={t("projects.menu.label", "Actions for {{title}}", {
            title: node.title,
          })}
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary",
            className,
          )}
        >
          <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
        </button>
      }
    />
  );
}
