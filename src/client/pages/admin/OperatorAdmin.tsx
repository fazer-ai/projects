import { type ReactNode, useMemo } from "react";
import {
  AccountDeletionBanner,
  useAccountDeletionNotice,
} from "@/client/components/AccountDeletionBanner";
import { BrandLockup } from "@/client/components/BrandLockup";
import {
  CreateOrganizationAction,
  LegacyRedirect,
  SignOut,
} from "@/client/components/OrganizationGate";
import { useAuth } from "@/client/contexts/AuthContext";
import { MeContext, useMe } from "@/client/contexts/MeContext";
import { AdminLayout } from "@/client/pages/admin/AdminLayout";

// NOTE: fazer-ai/projects#777 (docs/organizations.md, section 10). `/admin` with no organization in the
// address. Being the instance operator is not a role in an organization, so an operator who is in
// none administers the instance here, in a frame that reads nothing of an organization (no sidebar,
// projects, views nor notifications). Everyone else goes where any address with no slug goes: the
// Admin inside their organization, the sign-in, or the no-organization screen.
export function OperatorAdmin() {
  const { user, organizations, organizationsLoad } = useAuth();
  if (
    user?.role !== "ADMIN" ||
    organizationsLoad !== "loaded" ||
    organizations.length > 0
  )
    return <LegacyRedirect />;
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-bg-secondary pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
      <header className="flex flex-wrap items-center gap-2 border-border border-b px-4 py-2 md:px-6">
        <BrandLockup className="mr-auto" />
        <CreateOrganizationAction />
        <SignOut />
      </header>
      <AccountDeletionBanner />
      {/* NOTE: the scroller's classes are the app shell's (Layout.tsx), whose notes say why. */}
      <main
        id="main-content"
        tabIndex={-1}
        className="pb-[calc(--spacing(6)+env(safe-area-inset-bottom))] relative flex-1 [scrollbar-gutter:stable] overflow-y-auto px-4 pt-(--sticky-inset) focus:outline-none md:px-6"
      >
        <InAccountTimezone>
          <AdminLayout inOrganization={false} />
        </InAccountTimezone>
      </main>
    </div>
  );
}

// NOTE: fazer-ai/projects#1626. With no organization `/api/v1/me` is never read, so the dates here take
// the operator's timezone from the account's own notice.
function InAccountTimezone({ children }: { children: ReactNode }) {
  const me = useMe();
  const notice = useAccountDeletionNotice();
  const timezone = notice?.timezone ?? me.timezone;
  const value = useMemo(() => ({ ...me, timezone }), [me, timezone]);
  return <MeContext.Provider value={value}>{children}</MeContext.Provider>;
}
