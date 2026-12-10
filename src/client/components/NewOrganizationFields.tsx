import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import { appUrl } from "@/client/lib/pageOrganization";
import {
  normalizeOrganizationSlug,
  organizationSlugProblem,
} from "@/shared/organization-slugs";
import { organizationSlugCandidate } from "@/shared/organizations";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: fazer-ai/projects#851 (docs/organizations.md, section 8.1). The name and the address of an
// organization someone creates, the same on "New organization" and `/setup`: the address follows the
// name as it is typed (`organizationSlugCandidate`, the rule the server applies) until the person
// types one of their own, which then stays theirs. Both are optional. With no name, `blankSlug` is
// the address shown and sent ("New organization" draws a friendly code, `lince-azul-42`), or none,
// and the server decides (`/setup`, where an empty name leaves organization 1 as it is).
export function useNewOrganizationForm(
  options: { blankSlug?: string | null } = {},
) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [slugServerError, setSlugServerError] = useState<string | null>(null);

  const trimmedName = name.trim();
  const derivedSlug =
    trimmedName === ""
      ? (options.blankSlug ?? "")
      : organizationSlugCandidate(trimmedName, 0);
  const shownSlug = slugTouched ? slug : derivedSlug;
  const normalizedSlug = normalizeOrganizationSlug(shownSlug);
  const slugProblem =
    normalizedSlug === "" ? null : organizationSlugProblem(normalizedSlug);

  return {
    name,
    setName,
    shownSlug,
    setSlug: (value: string) => {
      setSlug(value);
      setSlugTouched(true);
      setSlugServerError(null);
    },
    slugTouched,
    normalizedSlug,
    slugProblem,
    slugServerError,
    setSlugServerError,
    trimmedName,
    valid: slugProblem === null,
    isDirty: trimmedName !== "" || (slugTouched && slug.trim() !== ""),
    // NOTE: an address left as the name suggests it is the server's to settle: it takes the next
    // free one (`acme-2`) instead of refusing one taken meanwhile. The code shown for an empty name
    // is sent, so the organization opens at the address the person saw.
    body: (): { name?: string; slug?: string } => ({
      ...(trimmedName !== "" ? { name: trimmedName } : {}),
      ...((slugTouched || trimmedName === "") && normalizedSlug !== ""
        ? { slug: normalizedSlug }
        : {}),
    }),
    reset: () => {
      setName("");
      setSlug("");
      setSlugTouched(false);
      setSlugServerError(null);
    },
  };
}

export type NewOrganizationForm = ReturnType<typeof useNewOrganizationForm>;

export function NewOrganizationFields({
  form,
  disabled,
  nameLabel,
  onEdit,
}: {
  form: NewOrganizationForm;
  disabled?: boolean;
  // NOTE: "Name" inside "New organization", whose title already says what is named; the sign-up
  // and the setup screens say "Organization name".
  nameLabel?: string;
  onEdit?: () => void;
}) {
  const { t } = useTranslation();
  const slugError =
    form.slugProblem === "reserved"
      ? t("organizations.slugReserved", "This address is reserved by the app.")
      : form.slugProblem === "format"
        ? t(
            "organizations.slugFormat",
            "2 to 32 characters, only lowercase letters, numbers and hyphens. No hyphen at the start, at the end or next to another.",
          )
        : form.slugServerError;
  return (
    <>
      <FormField label={nameLabel ?? t("common.name", "Name")}>
        <Input
          value={form.name}
          onChange={(e) => {
            form.setName(e.target.value);
            onEdit?.();
          }}
          maxLength={ORGANIZATION_NAME_MAX_LENGTH}
          autoComplete="organization"
          disabled={disabled}
        />
      </FormField>
      <FormField
        label={t("organizations.slug", "Address")}
        error={slugError}
        helperText={
          form.normalizedSlug
            ? t(
                "organizations.slugHelp",
                "Pages of this organization open at {{url}}",
                { url: appUrl("/", form.normalizedSlug) },
              )
            : undefined
        }
      >
        <Input
          value={form.shownSlug}
          onChange={(e) => {
            form.setSlug(e.target.value);
            onEdit?.();
          }}
          autoCapitalize="none"
          spellCheck={false}
          disabled={disabled}
        />
      </FormField>
    </>
  );
}
