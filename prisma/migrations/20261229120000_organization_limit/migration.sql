-- fazer-ai/projects#859 (docs/saas.md, section 3.8). How many organizations one person may own, when the
-- operator set a number for them; null is the plans' own limit.
ALTER TABLE "users" ADD COLUMN "organization_limit" INTEGER;

-- The organizations a person owns, for a transaction that acts in one of them: row-level security shows it
-- only that one's members (and the caller's own memberships, which are not the person being promoted). It
-- answers a number, never which organizations.
CREATE FUNCTION owned_organizations_count(person bigint) RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  SELECT count(*)::integer
  FROM "organization_members" m
  JOIN "organizations" o ON o."id" = m."org_id"
  WHERE m."user_id" = person AND m."role" = 'owner' AND o."deleted_at" IS NULL
$$;
