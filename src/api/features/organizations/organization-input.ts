import { t } from "elysia";
import { translate } from "@/api/lib/i18n";
import { InvalidNameError, InvalidSlugError } from "@/shared/organizations";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: fazer-ai/projects#851. The organization the first-run setup names, in the body of the Google
// sign-in that bootstraps it: its name and the address the person typed, both optional (an empty
// name leaves the organization as it is born, an empty address is derived from the name). Ignored
// by every sign-in that is not the bootstrap.
export const NewOrganizationField = t.Optional(
  t.Object({
    name: t.Optional(t.String({ maxLength: ORGANIZATION_NAME_MAX_LENGTH })),
    slug: t.Optional(t.String({ maxLength: 64 })),
  }),
);

// NOTE: the 422 of a name or an address refused, the same words for "New organization", Settings →
// Organization and `/setup`. Null for any other error.
export function organizationInputRefusal(
  error: unknown,
): { status: 422; error: string } | null {
  if (error instanceof InvalidNameError) {
    return {
      status: 422,
      error: translate(
        "errors.organizationNameRequired",
        "The organization needs a name",
      ),
    };
  }
  if (error instanceof InvalidSlugError) {
    return {
      status: 422,
      error:
        error.problem === "taken"
          ? translate("errors.slugTaken", "This address is already in use")
          : error.problem === "reserved"
            ? translate(
                "errors.slugReserved",
                "This address is reserved by the app",
              )
            : translate(
                "errors.slugFormat",
                "Use 2 to 32 lowercase letters, digits and hyphens, with no hyphen at the start, at the end or next to another",
              ),
    };
  }
  return null;
}

// NOTE: fazer-ai/projects#851. The name an organization nobody named is born with, in the language
// of the request that creates it ("Minha organização", "My organization"), renamable in Settings →
// Organization and from the suggestion after the sign-up.
export function defaultOrganizationName(): string {
  return translate("organizations.defaultName", "My organization");
}
