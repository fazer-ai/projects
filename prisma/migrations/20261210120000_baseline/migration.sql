-- The schema of fazer.ai projects as of v1.30.0, in one migration: it replaces the earlier baseline
-- (20261201230000_baseline, the history up to v1.24.0) and the five migrations after it, the last one
-- 20261208160000_agent_sessions_launch_dir.
--
-- A new database runs it whole. A database at v1.24.0 or later runs only what it lacks of those six,
-- each recorded in _prisma_migrations under its released name and checksum, as Prisma would have
-- recorded it, so an image of the release the database came from still finds nothing to migrate.
-- Production and every install at v1.30.0 lack none, so it creates nothing there. A database with
-- part of the history before v1.24.0 is refused: update it to v1.24.0 first, then to this release
-- (docs/self-hosting.md).
--
-- The schema is pg_dump of a database migrated to v1.30.0. The proof that every path reaches the
-- same schema and keeps every row is integration-tests/migration-squash.test.ts.

DO $squash$
DECLARE
  -- NOTE: the schema this runs in (Prisma's, or a migration test's scratch schema) is judged on its
  -- own: its _prisma_migrations, its users table. Read through EXECUTE, since a schema with no
  -- _prisma_migrations (a scratch schema) must not fail on the reference. A rolled-back attempt is
  -- not history: an interrupted first baseline leaves its row and an empty schema.
  "history" regclass := to_regclass(format('%I._prisma_migrations', current_schema()));
  "applied" text[] := '{}';
  "has_older" boolean := false;
BEGIN
  IF "history" IS NOT NULL THEN
    EXECUTE format(
      'SELECT coalesce(array_agg(migration_name::text) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL), ''{}''),
              coalesce(bool_or(migration_name < $1 AND rolled_back_at IS NULL), false)
       FROM %s',
      "history")
      INTO "applied", "has_older"
      USING '20261210120000_baseline';
  END IF;

  -- NOTE: a database at v1.24.0 or later has the earlier baseline's schema, applied by it or by the
  -- history it replaced. What it lacks of the five later migrations runs here, in their order, with
  -- the released SQL, and is recorded with the checksum Prisma gave each file (sha256), so the
  -- database ends as if each release had migrated it.
  IF '20261201230000_baseline' = ANY ("applied") OR '20261201220000_agent_sessions' = ANY ("applied") THEN
    IF NOT '20261201230000_baseline' = ANY ("applied") THEN
      EXECUTE format('INSERT INTO %s (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, $1, $2, clock_timestamp(), clock_timestamp(), 1)', "history")
        USING '2e91f052df0aa3cdeffc14527f98d91a5240eae45923312e70d3a4be973937a7', '20261201230000_baseline';
    END IF;

    IF NOT '20261203120000_agent_session_titles' = ANY ("applied") THEN
      ALTER TABLE "agent_sessions" ADD COLUMN "title" TEXT;
      EXECUTE format('INSERT INTO %s (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, $1, $2, clock_timestamp(), clock_timestamp(), 1)', "history")
        USING '12fcd5ae704437d7f7bbf3265e5f7e481ec7aa7d89e75e5ae30e9512beb564cd', '20261203120000_agent_session_titles';
    END IF;

    IF NOT '20261203130000_users_email_verified_at' = ANY ("applied") THEN
      -- NOTE: the default stamps every account that already exists as verified.
      ALTER TABLE "users" ADD COLUMN "email_verified_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP;
      CREATE INDEX "users_pending_idx" ON "users" ("created_at") WHERE "email_verified_at" IS NULL;
      EXECUTE format('INSERT INTO %s (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, $1, $2, clock_timestamp(), clock_timestamp(), 1)', "history")
        USING 'ce0553e4c1021a85d13f580429e206260458ee98eb4cf6588449b2eef94c8bb8', '20261203130000_users_email_verified_at';
    END IF;

    IF NOT '20261203130100_signup_codes_created_at' = ANY ("applied") THEN
      CREATE INDEX "signup_codes_created_at_idx" ON "signup_codes"("created_at");
      EXECUTE format('INSERT INTO %s (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, $1, $2, clock_timestamp(), clock_timestamp(), 1)', "history")
        USING '7f9ad676a5f10e6a2a8b3c9bb9d10b2ec8c626c622d11ba877052e9d4531f9fd', '20261203130100_signup_codes_created_at';
    END IF;

    IF NOT '20261204180000_users_pending_password' = ANY ("applied") THEN
      ALTER TABLE "users" ADD COLUMN "pending_password_hash" TEXT;
      UPDATE "users"
      SET "pending_password_hash" = "password_hash", "password_hash" = NULL
      WHERE "email_verified_at" IS NULL AND "password_hash" IS NOT NULL;
      ALTER TABLE "users" ADD COLUMN "password_unproven" BOOLEAN NOT NULL DEFAULT false;
      EXECUTE format('INSERT INTO %s (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, $1, $2, clock_timestamp(), clock_timestamp(), 1)', "history")
        USING '03516ef8b47e83add8e4301c42d5468a18d13ee5a07fda81c429011c79108356', '20261204180000_users_pending_password';
    END IF;

    IF NOT '20261208160000_agent_sessions_launch_dir' = ANY ("applied") THEN
      ALTER TABLE "agent_sessions" ADD COLUMN "launch_dir" TEXT;
      EXECUTE format('INSERT INTO %s (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, $1, $2, clock_timestamp(), clock_timestamp(), 1)', "history")
        USING 'b1279c6f0a13c7f3dc5ad22179de089235dbf9e3e8712f478577b5d427cd6c55', '20261208160000_agent_sessions_launch_dir';
    END IF;

    RAISE NOTICE 'baseline: the history up to v1.24.0 is applied, created only what came after it';
    RETURN;
  END IF;

  IF "has_older" OR to_regclass(format('%I.users', current_schema())) IS NOT NULL THEN
    RAISE EXCEPTION 'baseline: this database has part of the migration history before v1.24.0'
      USING HINT = 'Mark this migration rolled back (prisma migrate resolve --rolled-back 20261210120000_baseline), deploy v1.24.0, then this release again. docs/self-hosting.md, "Updating from before v1.24.0".';
  END IF;

  PERFORM set_config('check_function_bodies', 'off', true);

  -- The schema, as pg_dump wrote it.
CREATE TYPE "AccessChannel" AS ENUM (
    'web',
    'api',
    'mcp'
);

CREATE TYPE "ActorVia" AS ENUM (
    'WEB',
    'API_KEY',
    'MCP',
    'TELEGRAM',
    'SYSTEM',
    'IMPORT'
);

CREATE TYPE "ApiKeyScope" AS ENUM (
    'read',
    'write',
    'admin'
);

CREATE TYPE "AttachmentStatus" AS ENUM (
    'PENDING',
    'READY'
);

CREATE TYPE "BugReportDestinationKind" AS ENUM (
    'EMAIL',
    'WEBHOOK',
    'TRACKER'
);

CREATE TYPE "BugReportMessageRole" AS ENUM (
    'ADMIN',
    'REPORTER'
);

CREATE TYPE "BugReportSource" AS ENUM (
    'WEB',
    'MCP'
);

CREATE TYPE "BugReportStatus" AS ENUM (
    'NEW',
    'TRIAGED',
    'ACCEPTED',
    'DUPLICATE',
    'NOT_A_BUG',
    'AWAITING_RELEASE',
    'RESOLVED'
);

CREATE TYPE "DeletionSubject" AS ENUM (
    'organization',
    'account'
);

CREATE TYPE "DeletionVia" AS ENUM (
    'web',
    'api',
    'mcp',
    'operator'
);

CREATE TYPE "DescriptionFormat" AS ENUM (
    'MARKDOWN'
);

CREATE TYPE "EntityType" AS ENUM (
    'TASK',
    'PROJECT',
    'PAGE',
    'USER',
    'JOB',
    'LABEL',
    'STATUS',
    'LINK',
    'SAVED_VIEW',
    'WORKFLOW'
);

CREATE TYPE "ExportScope" AS ENUM (
    'organization',
    'personal'
);

CREATE TYPE "ExportStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'READY',
    'FAILED',
    'EXPIRED',
    'CANCELED'
);

CREATE TYPE "ImportStatus" AS ENUM (
    'UPLOADING',
    'PARSING',
    'REVIEW',
    'APPLYING',
    'DONE',
    'FAILED',
    'CANCELED',
    'UNDONE'
);

CREATE TYPE "JobStatus" AS ENUM (
    'PENDING',
    'CLAIMED',
    'DONE',
    'FAILED',
    'DEAD'
);

CREATE TYPE "LinkKind" AS ENUM (
    'RELATED',
    'SUBTASK_OF',
    'BLOCKS',
    'PRECEDES',
    'DUPLICATE_OF',
    'COPIED_FROM',
    'REFERENCES'
);

CREATE TYPE "NotificationChannel" AS ENUM (
    'WEB',
    'PUSH'
);

CREATE TYPE "NotificationKind" AS ENUM (
    'mention',
    'assignment',
    'agent_created',
    'comment',
    'reminder',
    'review',
    'export_request'
);

CREATE TYPE "OAuthResource" AS ENUM (
    'MCP',
    'REST'
);

CREATE TYPE "OrgRole" AS ENUM (
    'owner',
    'admin',
    'member'
);

CREATE TYPE "PersonalExportRequestReason" AS ENUM (
    'manual',
    'deletion'
);

CREATE TYPE "PhotoStorage" AS ENUM (
    'BUCKET',
    'DATABASE'
);

CREATE TYPE "PlanName" AS ENUM (
    'free',
    'pro'
);

CREATE TYPE "ProjectKind" AS ENUM (
    'STANDARD',
    'PERSONAL'
);

CREATE TYPE "RecurrenceMode" AS ENUM (
    'CALENDAR',
    'FROM_COMPLETION'
);

CREATE TYPE "ReminderAnchor" AS ENUM (
    'DUE',
    'START'
);

CREATE TYPE "ReminderKind" AS ENUM (
    'ABSOLUTE',
    'RELATIVE'
);

CREATE TYPE "ReviewOnApprove" AS ENUM (
    'complete',
    'return'
);

CREATE TYPE "SavedViewGroupBy" AS ENUM (
    'status',
    'assignee',
    'priority',
    'label'
);

CREATE TYPE "SavedViewLayout" AS ENUM (
    'list',
    'kanban',
    'gantt'
);

CREATE TYPE "StatusCategory" AS ENUM (
    'BACKLOG',
    'TODO',
    'IN_PROGRESS',
    'DONE',
    'CANCELED'
);

CREATE TYPE "SubscriptionReason" AS ENUM (
    'AUTHOR',
    'ASSIGNEE',
    'COMMENTER',
    'MENTIONED',
    'MANUAL'
);

CREATE TYPE "TaskWaitKind" AS ENUM (
    'REVIEW'
);

CREATE TYPE "TaskWaitOutcome" AS ENUM (
    'APPROVED',
    'CHANGES_REQUESTED',
    'CANCELED',
    'COMPLETED',
    'CLOSED',
    'DELETED',
    'ACCESS_LOST'
);

CREATE TYPE "UserKind" AS ENUM (
    'HUMAN',
    'AGENT'
);

CREATE TYPE "UserRole" AS ENUM (
    'USER',
    'ADMIN'
);

CREATE TYPE "WebauthnChallengeType" AS ENUM (
    'REGISTRATION',
    'CONDITIONAL_REGISTRATION'
);

CREATE FUNCTION app_org_id() RETURNS bigint
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT NULLIF(current_setting('app.org_id', true), '')::bigint $$;

CREATE FUNCTION app_user_id() RETURNS bigint
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::bigint $$;

CREATE FUNCTION assert_entity_org() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  "row" JSONB := to_jsonb(NEW);
  "i" INTEGER := 0;
  "etype" TEXT;
  "eid" BIGINT;
  "found" BIGINT;
BEGIN
  IF NEW."org_id" IS NULL THEN
    RETURN NEW;
  END IF;
  WHILE "i" < TG_NARGS LOOP
    "etype" := "row" ->> TG_ARGV["i"];
    "eid" := ("row" ->> TG_ARGV["i" + 1])::BIGINT;
    IF "etype" IS NOT NULL AND "eid" IS NOT NULL THEN
      "found" := "entity_org_id"("etype"::"EntityType", "eid");
      IF "found" IS NOT NULL AND "found" <> NEW."org_id" THEN
        RAISE EXCEPTION '%: % % is in organization %, the row in %', TG_TABLE_NAME, "etype", "eid", "found", NEW."org_id"
          USING ERRCODE = '23503';
      END IF;
    END IF;
    "i" := "i" + 2;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE FUNCTION assert_row_org() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
DECLARE
  "row" JSONB := to_jsonb(NEW);
  "i" INTEGER := 0;
  "ref" TEXT;
  "found" BIGINT;
BEGIN
  WHILE "i" < TG_NARGS LOOP
    "ref" := "row" ->> TG_ARGV["i"];
    IF "ref" IS NOT NULL THEN
      -- NOTE: the id is cast to the referenced column's own type (bigint, or uuid for profile_photos),
      -- so the lookup goes through its primary key.
      EXECUTE format(
        'SELECT "org_id" FROM %I WHERE "id" = $1::%s',
        TG_ARGV["i" + 1],
        (SELECT format_type("atttypid", "atttypmod") FROM pg_attribute
          WHERE "attrelid" = TG_ARGV["i" + 1]::regclass AND "attname" = 'id')
      ) INTO "found" USING "ref";
      IF "found" IS NOT NULL AND "found" IS DISTINCT FROM NEW."org_id" THEN
        RAISE EXCEPTION '%.%: % % is in organization %, the row in %', TG_TABLE_NAME, TG_ARGV["i"], TG_ARGV["i" + 1], "ref", "found", NEW."org_id"
          USING ERRCODE = '23503';
      END IF;
    END IF;
    "i" := "i" + 2;
  END LOOP;
  RETURN NEW;
END;
$_$;

CREATE FUNCTION assert_slug_free() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  own_id bigint;
BEGIN
  IF TG_TABLE_NAME = 'organizations' THEN
    own_id := NEW."id";
  ELSE
    own_id := NEW."org_id";
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('organization_slug:' || NEW."slug"));
  IF EXISTS (SELECT 1 FROM "organizations" o WHERE o."slug" = NEW."slug" AND o."id" <> own_id) THEN
    RAISE EXCEPTION 'slug % is taken', NEW."slug"
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'organization_slug_taken';
  END IF;
  DELETE FROM "organization_slugs" a
    WHERE a."slug" = NEW."slug" AND (TG_TABLE_NAME = 'organizations' OR a."org_id" <> own_id);
  RETURN NEW;
END;
$$;

CREATE FUNCTION assign_project_number() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."number" IS NULL AND NEW."org_id" = 1 THEN
    NEW."number" := NEW."id";
  END IF;
  -- NOTE: the previous release's `ensureInbox` inserts the Pessoal on every read of the tree, with
  -- `ON CONFLICT DO NOTHING` and no lookup first. That insert never lands while the person has one,
  -- so it takes the one it would conflict with's number instead of the counter, whose lock it would
  -- hold to its commit and which a task create in that Pessoal waits on while holding the
  -- Pessoal's task-order lock the old request asks for next (Codex r6 on #730). Two first inserts
  -- of one person's Pessoal wait on a lock of their own first, so the second looks after the first
  -- committed and finds it, whichever release runs it (Codex r7 on #730).
  IF NEW."number" IS NULL AND NEW."kind" = 'PERSONAL' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('personal-inbox:' || NEW."org_id" || ':' || NEW."owner_id", 0));
    SELECT p."number" INTO NEW."number" FROM "projects" p
    WHERE p."org_id" = NEW."org_id" AND p."owner_id" = NEW."owner_id" AND p."kind" = 'PERSONAL'
    LIMIT 1;
  END IF;
  IF NEW."number" IS NULL THEN
    PERFORM 1 FROM "task_workflows" WHERE "org_id" = NEW."org_id" AND "id" = NEW."workflow_id" FOR KEY SHARE;
    PERFORM 1 FROM "projects" WHERE "org_id" = NEW."org_id" AND "id" IN (NEW."parent_id", NEW."merged_into_id") FOR KEY SHARE;
    PERFORM 1 FROM "users" WHERE "id" = NEW."owner_id" FOR KEY SHARE;
    PERFORM 1 FROM "profile_photos" WHERE "id" = NEW."icon_id" FOR KEY SHARE;
    UPDATE "organizations" SET "next_project_number" = "next_project_number" + 1
    WHERE "id" = NEW."org_id"
    RETURNING "next_project_number" - 1 INTO NEW."number";
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION assign_task_number() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."number" IS NULL AND NEW."org_id" = 1 THEN
    NEW."number" := NEW."id";
  END IF;
  IF NEW."number" IS NULL THEN
    PERFORM 1 FROM "projects" WHERE "org_id" = NEW."org_id" AND "id" = NEW."project_id" FOR KEY SHARE;
    PERFORM 1 FROM "task_statuses" WHERE "org_id" = NEW."org_id" AND "id" = NEW."status_id" FOR KEY SHARE;
    PERFORM 1 FROM "users" WHERE "id" IN (NEW."created_by_id", NEW."done_by_id", NEW."deleted_by_id") FOR KEY SHARE;
    UPDATE "organizations" SET "next_task_number" = "next_task_number" + 1
    WHERE "id" = NEW."org_id"
    RETURNING "next_task_number" - 1 INTO NEW."number";
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION attachments_storage_bytes() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  "old_bytes" bigint := 0;
  "new_bytes" bigint := 0;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD."status" = 'READY' AND OLD."object_deleted_at" IS NULL THEN
    "old_bytes" := OLD."size";
  END IF;
  IF TG_OP <> 'DELETE' AND NEW."status" = 'READY' AND NEW."object_deleted_at" IS NULL THEN
    "new_bytes" := NEW."size";
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."org_id" IS DISTINCT FROM NEW."org_id" THEN
    IF "old_bytes" <> 0 THEN
      EXECUTE format('UPDATE %I.organizations SET storage_bytes = storage_bytes - $1 WHERE id = $2', TG_TABLE_SCHEMA)
        USING "old_bytes", OLD."org_id";
    END IF;
    IF "new_bytes" <> 0 THEN
      EXECUTE format('UPDATE %I.organizations SET storage_bytes = storage_bytes + $1 WHERE id = $2', TG_TABLE_SCHEMA)
        USING "new_bytes", NEW."org_id";
    END IF;
  ELSIF "new_bytes" <> "old_bytes" THEN
    EXECUTE format('UPDATE %I.organizations SET storage_bytes = storage_bytes + $1 WHERE id = $2', TG_TABLE_SCHEMA)
      USING "new_bytes" - "old_bytes", COALESCE(NEW."org_id", OLD."org_id");
  END IF;
  RETURN NULL;
END $_$;

CREATE FUNCTION comments_parent_is_root() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  parent RECORD;
BEGIN
  IF NEW."parent_id" IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT "parent_id", "entity_type", "entity_id" INTO parent FROM "comments" WHERE "id" = NEW."parent_id";
  IF parent."parent_id" IS NOT NULL THEN
    RAISE EXCEPTION 'comments.parent_id must name a root comment' USING ERRCODE = '23514';
  END IF;
  IF parent."entity_type" <> NEW."entity_type" OR parent."entity_id" <> NEW."entity_id" THEN
    RAISE EXCEPTION 'comments.parent_id must be on the same entity' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM "comments" WHERE "parent_id" = NEW."id") THEN
    RAISE EXCEPTION 'a comment with replies cannot become a reply' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION comments_updated_at_advances() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.updated_at <= OLD.updated_at THEN
    NEW.updated_at := OLD.updated_at + interval '1 millisecond';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION entity_org_id(etype "EntityType", eid bigint) RETURNS bigint
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE "etype"
    WHEN 'TASK' THEN (SELECT "org_id" FROM "tasks" WHERE "id" = "eid")
    WHEN 'PROJECT' THEN (SELECT "org_id" FROM "projects" WHERE "id" = "eid")
    WHEN 'LABEL' THEN (SELECT "org_id" FROM "labels" WHERE "id" = "eid")
    WHEN 'STATUS' THEN (SELECT "org_id" FROM "task_statuses" WHERE "id" = "eid")
    WHEN 'WORKFLOW' THEN (SELECT "org_id" FROM "task_workflows" WHERE "id" = "eid")
    WHEN 'SAVED_VIEW' THEN (SELECT "org_id" FROM "saved_views" WHERE "id" = "eid")
    WHEN 'LINK' THEN (SELECT "org_id" FROM "entity_links" WHERE "id" = "eid")
  END
$$;

CREATE FUNCTION fill_entity_number() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."entity_number" IS NULL THEN
    IF NEW."entity_type" = 'TASK' THEN
      SELECT "number" INTO NEW."entity_number" FROM "tasks" WHERE "id" = NEW."entity_id";
    ELSIF NEW."entity_type" = 'PROJECT' THEN
      SELECT "number" INTO NEW."entity_number" FROM "projects" WHERE "id" = NEW."entity_id";
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION jobs_reminder_org() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
BEGIN
  IF NEW."kind" = 'reminder_fire' AND NEW."org_id" IS NULL THEN
    EXECUTE format('SELECT r.org_id FROM %I.reminders r WHERE r.id::text = $1', TG_TABLE_SCHEMA)
      INTO NEW."org_id" USING NEW."payload"->>'reminderId';
  END IF;
  RETURN NEW;
END $_$;

CREATE FUNCTION org_number_pending() RETURNS bigint
    LANGUAGE sql IMMUTABLE
    AS $$ SELECT NULL::bigint $$;

CREATE FUNCTION organization_invite_of_token(hash text) RETURNS TABLE(id bigint, org_id bigint)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  SELECT i."id", i."org_id" FROM "organization_invites" i
  JOIN "organizations" o ON o."id" = i."org_id" AND o."deleted_at" IS NULL
  WHERE i."token_hash" = "hash"
$$;

CREATE FUNCTION organization_members_human_check() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (SELECT "kind" FROM "users" WHERE "id" = NEW."user_id") IS DISTINCT FROM 'HUMAN' THEN
    RAISE EXCEPTION 'only a person can be a member of an organization (user %)', NEW."user_id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'organization_members_human_check';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION organization_members_owner_check() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD."role" <> 'owner' OR (TG_OP = 'UPDATE' AND NEW."role" = 'owner' AND NEW."org_id" = OLD."org_id") THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM "users" WHERE "id" = OLD."user_id" AND "deactivated_at" IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM "organization_members" WHERE "org_id" = OLD."org_id")
     AND NOT EXISTS (
       SELECT 1 FROM "organization_members" m JOIN "users" u ON u."id" = m."user_id"
       WHERE m."org_id" = OLD."org_id" AND m."role" = 'owner' AND u."deactivated_at" IS NULL
     ) THEN
    RAISE EXCEPTION 'organization % would be left with no active owner', OLD."org_id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'organization_members_owner_check';
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION organizations_billing_row() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
BEGIN
  EXECUTE format('INSERT INTO %I.org_billing (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING', TG_TABLE_SCHEMA)
    USING NEW."id";
  RETURN NULL;
END $_$;

CREATE FUNCTION organizations_slug_format() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
DECLARE
  "reserved" text[] := ARRAY['api', 'assets', 'admin', 'convite', 'forgot-password', 'inbox',
    'lixeira', 'login', 'minhas', 'oauth', 'p', 'pessoas', 'proximas', 'revisoes', 'settings',
    'setup', 'signup', 't', 'today', 'upcoming', 'views', 'well-known', '_bun'];
  "respelled" text;
BEGIN
  -- NOTE: an UPDATE that names the slug without changing it fires the trigger too (`UPDATE OF` reads
  -- the columns assigned), as a write of the whole form does, and keeps an old slug as it is.
  IF NEW."slug" ~ '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,31}$'
     OR (TG_OP = 'UPDATE' AND NEW."slug" = OLD."slug") THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW."slug" ~ '^[a-z0-9][a-z0-9._-]{1,31}$' THEN
    "respelled" := btrim(regexp_replace(regexp_replace(NEW."slug", '[._]', '-', 'g'), '-+', '-', 'g'), '-');
    -- NOTE: a respelling the app reserves, or one too short to be a slug (`a_` is `a`), is answered as a
    -- taken slug, which the running release's sign-up retries with its next candidate (`a_-2` is
    -- `a-2`). The constraint's name goes in the message too, which is where that release's
    -- `isOrganizationSlugTaken` reads it (Codex r4 and r8 on #856).
    IF "respelled" = ANY ("reserved")
       OR "respelled" !~ '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,31}$' THEN
      RAISE EXCEPTION 'slug % is taken (organization_slug_taken)', NEW."slug"
        USING ERRCODE = 'unique_violation', CONSTRAINT = 'organization_slug_taken';
    END IF;
    -- NOTE: the old spelling's lock first, as a rename takes them (the old slug as an alias, then the
    -- new one), so a rename of an organization from `ana.souza` to `ana-souza` racing this insert waits
    -- instead of deadlocking (Codex r5 on #856).
    PERFORM pg_advisory_xact_lock(hashtext('organization_slug:' || NEW."slug"));
    PERFORM set_config('app.slug_rollout_alias_' || NEW."id", NEW."slug", true);
    NEW."slug" := "respelled";
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'slug % is not in the format of a slug (organizations_slug_format)', NEW."slug"
    USING ERRCODE = 'check_violation', CONSTRAINT = 'organizations_slug_format';
END
$_$;

CREATE FUNCTION organizations_slug_rollout_alias() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  "old_spelling" text := current_setting('app.slug_rollout_alias_' || NEW."id", true);
BEGIN
  IF "old_spelling" IS NOT NULL AND "old_spelling" <> '' THEN
    PERFORM set_config('app.slug_rollout_alias_' || NEW."id", '', true);
    INSERT INTO "organization_slugs" ("slug", "org_id") VALUES ("old_spelling", NEW."id");
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION organizations_uuid_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."uuid" IS DISTINCT FROM OLD."uuid" THEN
    RAISE EXCEPTION 'organizations.uuid never changes' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION project_access_closer(start bigint) RETURNS bigint
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
  "cur" BIGINT := "start";
  "up" BIGINT;
  "private" BOOLEAN;
  "steps" INTEGER := 0;
BEGIN
  LOOP
    SELECT p."parent_id", p."is_private" INTO "up", "private" FROM "projects" p WHERE p."id" = "cur";
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF "private" THEN RETURN "cur"; END IF;
    IF "up" IS NULL THEN RETURN NULL; END IF;
    "steps" := "steps" + 1;
    IF "steps" > 100000 THEN
      RAISE EXCEPTION 'project_access: no root above project % within 100000 levels', "start";
    END IF;
    "cur" := "up";
  END LOOP;
END;
$$;

CREATE FUNCTION project_access_on_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE "tops" BIGINT[];
BEGIN
  INSERT INTO "project_access_paths" ("project_id", "ancestor_id", "depth", "org_id")
  SELECT n."id", n."id", 0, n."org_id" FROM "inserted" n WHERE n."kind" = 'PERSONAL'
  ON CONFLICT DO NOTHING;
  SELECT array_agg(n."id") INTO "tops" FROM "inserted" n
  WHERE n."kind" <> 'PERSONAL'
    AND (n."parent_id" IS NULL OR n."parent_id" NOT IN (SELECT "id" FROM "inserted"));
  IF "tops" IS NOT NULL THEN
    PERFORM "project_access_rebuild"("tops");
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION project_access_on_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE "tops" BIGINT[];
BEGIN
  WITH "changed" AS (
    SELECT n."id", n."parent_id" FROM "updated" n JOIN "previous" o ON o."id" = n."id"
    WHERE o."parent_id" IS DISTINCT FROM n."parent_id"
       OR o."is_private" IS DISTINCT FROM n."is_private"
  )
  SELECT array_agg(c."id") INTO "tops" FROM "changed" c
  WHERE c."parent_id" IS NULL OR c."parent_id" NOT IN (SELECT "id" FROM "changed");
  IF "tops" IS NOT NULL THEN
    PERFORM "project_access_rebuild"("tops");
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION project_access_rebuild(roots bigint[]) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(727501::bigint);

  CREATE TEMP TABLE "project_access_scope" ("id" BIGINT PRIMARY KEY, "closer" BIGINT, "deepest" INTEGER) ON COMMIT DROP;

  INSERT INTO "project_access_scope" ("id", "closer", "deepest")
  WITH RECURSIVE "down"("id", "closer", "d") AS (
    SELECT r."id", "project_access_closer"(r."id"), 0
    FROM (SELECT DISTINCT unnest("roots") AS "id") r
    UNION ALL
    SELECT c."id", CASE WHEN c."is_private" THEN c."id" ELSE dn."closer" END, dn."d" + 1
    FROM "projects" c JOIN "down" dn ON c."parent_id" = dn."id"
    WHERE dn."d" < 100000
  )
  SELECT DISTINCT ON ("id") "id", "closer", MAX("d") OVER () FROM "down" ORDER BY "id", "d";

  -- NOTE: a walk that reached the limit did not reach the bottom (only a cycle gets there), so the
  -- chains it would write are not known to be complete: refuse rather than write a partial one.
  IF EXISTS (SELECT 1 FROM "project_access_scope" WHERE "deepest" >= 100000) THEN
    RAISE EXCEPTION 'project_access: the subtree below % is deeper than 100000 levels', "roots";
  END IF;

  DELETE FROM "project_access_paths" x
  USING "project_access_scope" s WHERE x."project_id" = s."id";

  INSERT INTO "project_access_paths" ("project_id", "ancestor_id", "depth", "org_id")
  WITH RECURSIVE "up"("project_id", "ancestor_id", "closer", "depth") AS (
    SELECT s."id", s."id", s."closer", 0 FROM "project_access_scope" s
    UNION ALL
    SELECT u."project_id", parent."id", u."closer", u."depth" + 1
    FROM "up" u
    JOIN "projects" cur ON cur."id" = u."ancestor_id"
    JOIN "projects" parent ON parent."id" = cur."parent_id"
    WHERE u."closer" IS NOT NULL AND u."ancestor_id" <> u."closer" AND u."depth" < 100000
  )
  SELECT u."project_id", u."ancestor_id", MIN(u."depth"), p."org_id"
  FROM "up" u JOIN "projects" p ON p."id" = u."project_id"
  GROUP BY u."project_id", u."ancestor_id", p."org_id";

  IF EXISTS (
    SELECT 1 FROM "project_access_paths" x JOIN "project_access_scope" s ON s."id" = x."project_id"
    WHERE x."depth" >= 100000
  ) THEN
    RAISE EXCEPTION 'project_access: a chain below % is longer than 100000 levels', "roots";
  END IF;

  DROP TABLE "project_access_scope";
END;
$$;

CREATE FUNCTION task_status_workflow_check() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  "bad" BIGINT;
  "project" BIGINT;
  "status_workflow" BIGINT;
  "project_workflow" BIGINT;
BEGIN
  IF TG_TABLE_NAME = 'tasks' THEN
    SELECT t."project_id", s."workflow_id" INTO "project", "status_workflow"
      FROM "tasks" t
      JOIN "task_statuses" s ON s."id" = t."status_id"
      WHERE t."id" = NEW."id";
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('task_status_workflow', "project"));
    SELECT p."workflow_id" INTO "project_workflow"
      FROM "projects" p WHERE p."id" = "project";
    IF "project_workflow" <> "status_workflow" THEN
      "bad" := NEW."id";
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('task_status_workflow', NEW."id"));
    SELECT p."workflow_id" INTO "project_workflow"
      FROM "projects" p WHERE p."id" = NEW."id";
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    SELECT t."id" INTO "bad"
      FROM "tasks" t
      JOIN "task_statuses" s ON s."id" = t."status_id"
      WHERE t."project_id" = NEW."id" AND s."workflow_id" <> "project_workflow"
      LIMIT 1;
  END IF;
  IF "bad" IS NOT NULL THEN
    RAISE EXCEPTION 'task % is on a status outside its project''s workflow', "bad"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tasks_status_workflow_check';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION task_status_workflow_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."workflow_id" <> OLD."workflow_id" THEN
    RAISE EXCEPTION 'status % cannot change workflow', OLD."id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'task_statuses_workflow_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION tasks_updated_at_advances() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.updated_at <= OLD.updated_at THEN
    NEW.updated_at := OLD.updated_at + interval '1 millisecond';
  END IF;
  RETURN NEW;
END
$$;

CREATE TABLE access_records (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    principal "UserKind" NOT NULL,
    org_id bigint,
    ip inet NOT NULL,
    port integer,
    channel "AccessChannel" NOT NULL,
    occurred_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY access_records FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE access_records_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE access_records_id_seq OWNED BY access_records.id;

CREATE TABLE activities (
    id bigint NOT NULL,
    entity_type "EntityType" NOT NULL,
    entity_id bigint NOT NULL,
    actor_id bigint,
    actor_via "ActorVia" NOT NULL,
    action text NOT NULL,
    before jsonb,
    after jsonb,
    meta jsonb,
    dispatched_at timestamp(3) without time zone,
    created_at timestamp(3) without time zone DEFAULT clock_timestamp() NOT NULL,
    actor_key_id bigint,
    fanned_out_at timestamp(3) without time zone,
    actor_oauth_client_id bigint,
    org_id bigint DEFAULT app_org_id(),
    entity_number bigint
);

ALTER TABLE ONLY activities FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE activities_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE activities_id_seq OWNED BY activities.id;

CREATE TABLE agent_sessions (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    owner_id bigint NOT NULL,
    agent_id bigint NOT NULL,
    task_id bigint NOT NULL,
    client text NOT NULL,
    session_id text NOT NULL,
    cwd text,
    url text,
    wrote boolean DEFAULT false NOT NULL,
    first_seen_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_seen_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    title text,
    launch_dir text,
    CONSTRAINT agent_sessions_client_length CHECK (((char_length(client) >= 1) AND (char_length(client) <= 64))),
    CONSTRAINT agent_sessions_cwd_length CHECK (((cwd IS NULL) OR ((char_length(cwd) >= 1) AND (char_length(cwd) <= 4096)))),
    CONSTRAINT agent_sessions_session_id_length CHECK (((char_length(session_id) >= 1) AND (char_length(session_id) <= 200))),
    CONSTRAINT agent_sessions_url_length CHECK (((url IS NULL) OR ((char_length(url) >= 1) AND (char_length(url) <= 2048))))
);

ALTER TABLE ONLY agent_sessions FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE agent_sessions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE agent_sessions_id_seq OWNED BY agent_sessions.id;

CREATE TABLE api_keys (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    created_by_user_id bigint,
    name text NOT NULL,
    token_hash text NOT NULL,
    prefix text NOT NULL,
    scopes "ApiKeyScope"[],
    expires_at timestamp(3) without time zone,
    revoked_at timestamp(3) without time zone,
    last_used_at timestamp(3) without time zone,
    created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) without time zone NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    instance_operator boolean DEFAULT false NOT NULL,
    CONSTRAINT api_keys_scopes_not_empty_check CHECK ((cardinality(scopes) > 0))
);

ALTER TABLE ONLY api_keys FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE api_keys_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE api_keys_id_seq OWNED BY api_keys.id;

CREATE TABLE attachment_attempts (
    id bigint NOT NULL,
    attachment_id bigint NOT NULL,
    key text NOT NULL,
    writable_until timestamp(3) with time zone NOT NULL,
    swept_at timestamp(3) with time zone,
    object_deleted_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY attachment_attempts FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE attachment_attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE attachment_attempts_id_seq OWNED BY attachment_attempts.id;

CREATE TABLE attachments (
    id bigint NOT NULL,
    task_id bigint NOT NULL,
    comment_id bigint,
    uploaded_by_id bigint,
    uploaded_via "ActorVia" NOT NULL,
    storage_key text NOT NULL,
    file_name text NOT NULL,
    content_type text NOT NULL,
    size integer NOT NULL,
    sha256 text,
    status "AttachmentStatus" DEFAULT 'PENDING'::"AttachmentStatus" NOT NULL,
    external_source text,
    external_id text,
    completed_at timestamp(3) with time zone,
    deleted_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    writable_until timestamp(3) with time zone,
    swept_at timestamp(3) with time zone,
    object_deleted_at timestamp(3) with time zone,
    upload_key text,
    upload_deleted_at timestamp(3) with time zone,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    CONSTRAINT attachments_ready_check CHECK (((status <> 'READY'::"AttachmentStatus") OR (completed_at IS NOT NULL))),
    CONSTRAINT attachments_sha256_check CHECK (((sha256 IS NULL) OR (sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT attachments_size_check CHECK ((size > 0))
);

ALTER TABLE ONLY attachments FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE attachments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE attachments_id_seq OWNED BY attachments.id;

CREATE TABLE bug_report_attachments (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    report_id bigint NOT NULL,
    message_id bigint,
    "position" integer NOT NULL,
    filename text NOT NULL,
    content_type text NOT NULL,
    size integer NOT NULL,
    sha256 text NOT NULL,
    data bytea NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_report_attachments FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_report_attachments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_report_attachments_id_seq OWNED BY bug_report_attachments.id;

CREATE TABLE bug_report_deliveries (
    id bigint NOT NULL,
    report_id bigint NOT NULL,
    destination_id bigint NOT NULL,
    ok boolean NOT NULL,
    detail text NOT NULL,
    sent_count integer,
    total_count integer,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_report_deliveries FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_report_deliveries_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_report_deliveries_id_seq OWNED BY bug_report_deliveries.id;

CREATE TABLE bug_report_destinations (
    id bigint NOT NULL,
    kind "BugReportDestinationKind" NOT NULL,
    name text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    config text NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_report_destinations FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_report_destinations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_report_destinations_id_seq OWNED BY bug_report_destinations.id;

CREATE TABLE bug_report_messages (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    report_id bigint NOT NULL,
    author_id bigint,
    role "BugReportMessageRole" NOT NULL,
    body text NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_report_messages FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_report_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_report_messages_id_seq OWNED BY bug_report_messages.id;

CREATE TABLE bug_report_reply_submissions (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    reporter_id bigint NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_report_reply_submissions FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_report_reply_submissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_report_reply_submissions_id_seq OWNED BY bug_report_reply_submissions.id;

CREATE TABLE bug_report_submissions (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    reporter_id bigint NOT NULL,
    mcp_client_id text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_report_submissions FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_report_submissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_report_submissions_id_seq OWNED BY bug_report_submissions.id;

CREATE TABLE bug_reports (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    reporter_id bigint NOT NULL,
    source "BugReportSource" NOT NULL,
    mcp_client_id text,
    mcp_client_name text,
    description text NOT NULL,
    context jsonb NOT NULL,
    status "BugReportStatus" DEFAULT 'NEW'::"BugReportStatus" NOT NULL,
    internal_note text,
    issue_url text,
    issue_attempt_marker text,
    issue_attempt_at timestamp(3) with time zone,
    issue_attempt_destination_id bigint,
    issue_attempt_target text,
    resolved_version text,
    resolved_at timestamp(3) with time zone,
    notified_at timestamp(3) with time zone,
    release_email_claimed_at timestamp(3) with time zone,
    marked_version text,
    release_note text,
    last_admin_message_at timestamp(3) with time zone,
    last_reporter_message_at timestamp(3) with time zone,
    reporter_read_at timestamp(3) with time zone,
    status_changed_at timestamp(3) with time zone,
    admin_read_at timestamp(3) with time zone,
    content_hash text NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY bug_reports FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE bug_reports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE bug_reports_id_seq OWNED BY bug_reports.id;

CREATE TABLE comment_reactions (
    comment_id bigint NOT NULL,
    user_id bigint NOT NULL,
    emoji text NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    CONSTRAINT comment_reactions_emoji_check CHECK (((char_length(emoji) >= 1) AND (char_length(emoji) <= 40)))
);

ALTER TABLE ONLY comment_reactions FORCE ROW LEVEL SECURITY;

CREATE TABLE comments (
    id bigint NOT NULL,
    entity_type "EntityType" NOT NULL,
    entity_id bigint NOT NULL,
    author_id bigint NOT NULL,
    author_via "ActorVia" NOT NULL,
    body text NOT NULL,
    mention_user_ids bigint[] DEFAULT ARRAY[]::bigint[],
    edited_at timestamp(3) with time zone,
    deleted_at timestamp(3) with time zone,
    external_id text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    edited_by_id bigint,
    parent_id bigint,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    external_source text,
    imported_author jsonb,
    CONSTRAINT comments_body_not_blank_check CHECK ((body ~ '[^[:space:]]'::text))
);

ALTER TABLE ONLY comments FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE comments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE comments_id_seq OWNED BY comments.id;

CREATE TABLE community_grants (
    user_id bigint NOT NULL,
    email text NOT NULL,
    eligible boolean NOT NULL,
    status text,
    period_end timestamp(3) with time zone,
    hold boolean DEFAULT false NOT NULL,
    checked_at timestamp(3) with time zone NOT NULL,
    last_attempt_at timestamp(3) with time zone NOT NULL,
    failing_since timestamp(3) with time zone,
    last_error text,
    last_event_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE deletion_requests (
    id bigint NOT NULL,
    subject "DeletionSubject" NOT NULL,
    org_id bigint,
    user_id bigint,
    subject_name text,
    subject_slug text,
    requested_by_id bigint,
    requested_via "DeletionVia" NOT NULL,
    operator_id bigint,
    reason text,
    locale text DEFAULT 'pt-BR'::text NOT NULL,
    requested_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    due_at timestamp(3) with time zone NOT NULL,
    warned_at timestamp(3) with time zone,
    canceled_at timestamp(3) with time zone,
    canceled_by_id bigint,
    canceled_via "DeletionVia",
    executed_at timestamp(3) with time zone,
    object_keys text[] DEFAULT ARRAY[]::text[] NOT NULL,
    objects_first_deleted_at timestamp(3) with time zone,
    objects_deleted_at timestamp(3) with time zone,
    objects_done integer DEFAULT 0 NOT NULL,
    objects_second_pass_at timestamp(3) with time zone,
    settled_at timestamp(3) with time zone,
    objects_bucket text,
    objects_inventory jsonb,
    CONSTRAINT deletion_requests_objects_done_check CHECK ((objects_done >= 0)),
    CONSTRAINT deletion_requests_operator_check CHECK ((((requested_via = 'operator'::"DeletionVia") AND (operator_id IS NOT NULL) AND (reason IS NOT NULL)) OR ((requested_via <> 'operator'::"DeletionVia") AND (operator_id IS NULL) AND (reason IS NULL)))),
    CONSTRAINT deletion_requests_settled_check CHECK (((NOT ((canceled_at IS NOT NULL) AND (executed_at IS NOT NULL))) AND ((settled_at IS NULL) = ((canceled_at IS NULL) AND (executed_at IS NULL))))),
    CONSTRAINT deletion_requests_subject_check CHECK ((((subject = 'organization'::"DeletionSubject") AND (org_id IS NOT NULL) AND (user_id IS NULL)) OR ((subject = 'account'::"DeletionSubject") AND (user_id IS NOT NULL) AND (org_id IS NULL)))),
    CONSTRAINT deletion_requests_subject_name_check CHECK ((((subject = 'organization'::"DeletionSubject") AND (subject_name IS NOT NULL)) OR ((subject = 'account'::"DeletionSubject") AND (subject_name IS NULL) AND (subject_slug IS NULL))))
);

ALTER TABLE ONLY deletion_requests FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE deletion_requests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE deletion_requests_id_seq OWNED BY deletion_requests.id;

CREATE TABLE entity_links (
    id bigint NOT NULL,
    from_type "EntityType" NOT NULL,
    from_id bigint NOT NULL,
    to_type "EntityType" NOT NULL,
    to_id bigint NOT NULL,
    kind "LinkKind" NOT NULL,
    created_by_id bigint NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    CONSTRAINT entity_links_not_self_check CHECK (((from_type <> to_type) OR (from_id <> to_id))),
    CONSTRAINT entity_links_related_ordered_check CHECK (((kind <> 'RELATED'::"LinkKind") OR (ROW(from_type, from_id) < ROW(to_type, to_id))))
);

ALTER TABLE ONLY entity_links FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE entity_links_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE entity_links_id_seq OWNED BY entity_links.id;

CREATE TABLE entity_subscriptions (
    entity_type "EntityType" NOT NULL,
    entity_id bigint NOT NULL,
    user_id bigint NOT NULL,
    reasons "SubscriptionReason"[],
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    CONSTRAINT entity_subscriptions_reasons_check CHECK ((COALESCE(cardinality(reasons), 0) >= 1))
);

ALTER TABLE ONLY entity_subscriptions FORCE ROW LEVEL SECURITY;

CREATE TABLE exports (
    id bigint NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    uuid uuid DEFAULT gen_random_uuid() NOT NULL,
    scope "ExportScope" NOT NULL,
    requested_by_id bigint,
    requested_key_id bigint,
    requested_oauth_client_id bigint,
    requested_oauth_resource "OAuthResource",
    person_id bigint,
    include_attachments boolean DEFAULT true NOT NULL,
    locale text DEFAULT 'pt-BR'::text NOT NULL,
    status "ExportStatus" DEFAULT 'PENDING'::"ExportStatus" NOT NULL,
    storage_key text,
    file_name text,
    size bigint,
    sha256 text,
    counts jsonb,
    error text,
    staged_at timestamp(3) with time zone,
    staging jsonb,
    checkpoint jsonb,
    cleaned_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    started_at timestamp(3) with time zone,
    finished_at timestamp(3) with time zone,
    expires_at timestamp(3) with time zone,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT exports_ready_check CHECK (((status <> 'READY'::"ExportStatus") OR ((storage_key IS NOT NULL) AND (expires_at IS NOT NULL)))),
    CONSTRAINT exports_sha256_check CHECK (((sha256 IS NULL) OR (sha256 ~ '^[0-9a-f]{64}$'::text)))
);

ALTER TABLE ONLY exports FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE exports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE exports_id_seq OWNED BY exports.id;

CREATE TABLE idempotency_keys (
    id bigint NOT NULL,
    principal_user_id bigint NOT NULL,
    key text NOT NULL,
    request_hash text NOT NULL,
    response_status integer,
    response_body text,
    completed_at timestamp(3) without time zone,
    expires_at timestamp(3) without time zone NOT NULL,
    created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY idempotency_keys FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE idempotency_keys_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE idempotency_keys_id_seq OWNED BY idempotency_keys.id;

CREATE TABLE import_items (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    import_id bigint NOT NULL,
    entity_type text NOT NULL,
    entity_id bigint NOT NULL,
    links_resolved_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY import_items FORCE ROW LEVEL SECURITY;

CREATE TABLE imports (
    id bigint NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    uuid uuid DEFAULT gen_random_uuid() NOT NULL,
    source text DEFAULT 'projects'::text NOT NULL,
    input text DEFAULT 'file'::text NOT NULL,
    scope "ExportScope",
    requested_by_id bigint,
    person_id bigint,
    status "ImportStatus" DEFAULT 'UPLOADING'::"ImportStatus" NOT NULL,
    upload_key text,
    archive_path text,
    archive_size bigint,
    credential text,
    options jsonb DEFAULT '{}'::jsonb NOT NULL,
    mapping jsonb DEFAULT '{}'::jsonb NOT NULL,
    plan jsonb,
    report jsonb,
    error text,
    applied_at timestamp(3) with time zone,
    checkpoint jsonb,
    cleaned_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    started_at timestamp(3) with time zone,
    finished_at timestamp(3) with time zone,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT imports_archive_check CHECK (((upload_key IS NULL) OR (archive_path IS NULL)))
);

ALTER TABLE ONLY imports FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE imports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE imports_id_seq OWNED BY imports.id;

CREATE TABLE jobs (
    id bigint NOT NULL,
    kind text NOT NULL,
    dedupe_key text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    run_at timestamp(3) without time zone NOT NULL,
    status "JobStatus" DEFAULT 'PENDING'::"JobStatus" NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 5 NOT NULL,
    claimed_at timestamp(3) without time zone,
    claim_seq integer DEFAULT 0 NOT NULL,
    rearmed boolean DEFAULT false NOT NULL,
    last_error text,
    created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint
);

ALTER TABLE ONLY jobs FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE jobs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE jobs_id_seq OWNED BY jobs.id;

CREATE TABLE labels (
    id bigint NOT NULL,
    title text NOT NULL,
    color text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY labels FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE labels_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE labels_id_seq OWNED BY labels.id;

CREATE TABLE mcp_oauth_access_tokens (
    id bigint NOT NULL,
    token_hash text NOT NULL,
    client_id text NOT NULL,
    agent_id bigint NOT NULL,
    scopes "ApiKeyScope"[],
    revoked_at timestamp(3) with time zone,
    expires_at timestamp(3) with time zone NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    resource "OAuthResource" DEFAULT 'MCP'::"OAuthResource" NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY mcp_oauth_access_tokens FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE mcp_oauth_access_tokens_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE mcp_oauth_access_tokens_id_seq OWNED BY mcp_oauth_access_tokens.id;

CREATE TABLE mcp_oauth_authorization_codes (
    id bigint NOT NULL,
    code_hash text NOT NULL,
    client_id text NOT NULL,
    agent_id bigint NOT NULL,
    redirect_uri text NOT NULL,
    scopes "ApiKeyScope"[],
    code_challenge text NOT NULL,
    resource text,
    consumed_at timestamp(3) with time zone,
    expires_at timestamp(3) with time zone NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY mcp_oauth_authorization_codes FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE mcp_oauth_authorization_codes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE mcp_oauth_authorization_codes_id_seq OWNED BY mcp_oauth_authorization_codes.id;

CREATE TABLE mcp_oauth_client_approvals (
    id bigint NOT NULL,
    agent_id bigint NOT NULL,
    client_id text NOT NULL,
    scopes "ApiKeyScope"[],
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    resource "OAuthResource" DEFAULT 'MCP'::"OAuthResource" NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY mcp_oauth_client_approvals FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE mcp_oauth_client_approvals_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE mcp_oauth_client_approvals_id_seq OWNED BY mcp_oauth_client_approvals.id;

CREATE TABLE mcp_oauth_clients (
    id bigint NOT NULL,
    client_id text NOT NULL,
    name text NOT NULL,
    redirect_uris text[],
    first_party boolean DEFAULT false NOT NULL,
    dynamically_registered boolean DEFAULT false NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL
);

CREATE SEQUENCE mcp_oauth_clients_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE mcp_oauth_clients_id_seq OWNED BY mcp_oauth_clients.id;

CREATE TABLE mcp_oauth_pending_authorizations (
    id bigint NOT NULL,
    request_hash text NOT NULL,
    client_id text NOT NULL,
    user_id bigint NOT NULL,
    redirect_uri text NOT NULL,
    scopes "ApiKeyScope"[],
    code_challenge text NOT NULL,
    resource text,
    state text,
    consumed_at timestamp(3) with time zone,
    expires_at timestamp(3) with time zone NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    requested_scope text,
    issuer text
);

ALTER TABLE ONLY mcp_oauth_pending_authorizations FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE mcp_oauth_pending_authorizations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE mcp_oauth_pending_authorizations_id_seq OWNED BY mcp_oauth_pending_authorizations.id;

CREATE TABLE mcp_oauth_refresh_tokens (
    id bigint NOT NULL,
    token_hash text NOT NULL,
    client_id text NOT NULL,
    agent_id bigint NOT NULL,
    scopes "ApiKeyScope"[],
    rotated_at timestamp(3) with time zone,
    revoked_at timestamp(3) with time zone,
    expires_at timestamp(3) with time zone NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    resource "OAuthResource" DEFAULT 'MCP'::"OAuthResource" NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY mcp_oauth_refresh_tokens FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE mcp_oauth_refresh_tokens_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE mcp_oauth_refresh_tokens_id_seq OWNED BY mcp_oauth_refresh_tokens.id;

CREATE TABLE notification_preferences (
    user_id bigint NOT NULL,
    web_kinds "NotificationKind"[] DEFAULT ARRAY['mention'::"NotificationKind", 'assignment'::"NotificationKind", 'agent_created'::"NotificationKind", 'comment'::"NotificationKind", 'reminder'::"NotificationKind", 'review'::"NotificationKind"],
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    push_kinds "NotificationKind"[] DEFAULT ARRAY[]::"NotificationKind"[]
);

CREATE TABLE notifications (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    channel "NotificationChannel" NOT NULL,
    kind "NotificationKind" NOT NULL,
    dedupe_key text NOT NULL,
    actor_id bigint,
    activity_id bigint,
    entity_type "EntityType",
    entity_id bigint,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    sent_at timestamp(3) with time zone,
    read_at timestamp(3) with time zone,
    archived_at timestamp(3) with time zone,
    error text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    entity_number bigint
);

ALTER TABLE ONLY notifications FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE notifications_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE notifications_id_seq OWNED BY notifications.id;

CREATE TABLE operator_audit (
    id bigint NOT NULL,
    operator_id bigint NOT NULL,
    org_id bigint NOT NULL,
    action text NOT NULL,
    reason text,
    payload jsonb,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY operator_audit FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE operator_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE operator_audit_id_seq OWNED BY operator_audit.id;

CREATE TABLE org_billing (
    org_id bigint NOT NULL,
    plan "PlanName" DEFAULT 'free'::"PlanName" NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY org_billing FORCE ROW LEVEL SECURITY;

CREATE TABLE org_community_grants (
    org_id bigint NOT NULL,
    grantor_id bigint NOT NULL,
    granted_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    ended_at timestamp(3) with time zone,
    ended_reason text,
    settled_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT org_community_grants_ended_check CHECK ((((ended_at IS NULL) AND (ended_reason IS NULL)) OR ((ended_at IS NOT NULL) AND (ended_reason = ANY (ARRAY['not_eligible'::text, 'hub_unreachable'::text, 'not_owner'::text, 'moved'::text])))))
);

ALTER TABLE ONLY org_community_grants FORCE ROW LEVEL SECURITY;

CREATE TABLE organization_invites (
    id bigint NOT NULL,
    org_id bigint NOT NULL,
    email text NOT NULL,
    role "OrgRole" NOT NULL,
    token_hash text NOT NULL,
    invited_by_id bigint NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL,
    accepted_at timestamp(3) with time zone,
    accepted_by_id bigint,
    revoked_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT organization_invites_accepted_check CHECK (((accepted_at IS NULL) = (accepted_by_id IS NULL))),
    CONSTRAINT organization_invites_closed_once_check CHECK (((accepted_at IS NULL) OR (revoked_at IS NULL))),
    CONSTRAINT organization_invites_email_lowercase_check CHECK ((email = lower(email))),
    CONSTRAINT organization_invites_role_check CHECK ((role <> 'owner'::"OrgRole")),
    CONSTRAINT organization_invites_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY organization_invites FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE organization_invites_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE organization_invites_id_seq OWNED BY organization_invites.id;

CREATE TABLE organization_members (
    org_id bigint NOT NULL,
    user_id bigint NOT NULL,
    role "OrgRole" DEFAULT 'member'::"OrgRole" NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY organization_members FORCE ROW LEVEL SECURITY;

CREATE TABLE organization_slugs (
    slug text NOT NULL,
    org_id bigint NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT organization_slugs_slug_format_check CHECK ((slug ~ '^[a-z0-9][a-z0-9._-]{1,31}$'::text))
);

ALTER TABLE ONLY organization_slugs FORCE ROW LEVEL SECURITY;

CREATE TABLE organizations (
    id bigint NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    next_task_number bigint DEFAULT 1 NOT NULL,
    next_project_number bigint DEFAULT 1 NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    deleted_at timestamp(3) with time zone,
    storage_bytes bigint DEFAULT 0 NOT NULL,
    naming_offer_pending boolean DEFAULT false NOT NULL,
    suspended_at timestamp(3) with time zone,
    uuid uuid DEFAULT gen_random_uuid() NOT NULL,
    CONSTRAINT organizations_slug_format_check CHECK ((slug ~ '^[a-z0-9][a-z0-9._-]{1,31}$'::text))
);

ALTER TABLE ONLY organizations FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE organizations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE organizations_id_seq OWNED BY organizations.id;

CREATE TABLE passkeys (
    id text NOT NULL,
    user_id bigint NOT NULL,
    public_key bytea NOT NULL,
    counter bigint DEFAULT 0 NOT NULL,
    transports text[],
    device_type text NOT NULL,
    backed_up boolean NOT NULL,
    name text,
    provider text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_used_at timestamp(3) with time zone
);

CREATE TABLE password_reset_codes (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL,
    consumed_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE SEQUENCE password_reset_codes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE password_reset_codes_id_seq OWNED BY password_reset_codes.id;

CREATE TABLE personal_export_requests (
    org_id bigint DEFAULT app_org_id() NOT NULL,
    id bigint NOT NULL,
    uuid uuid DEFAULT gen_random_uuid() NOT NULL,
    requested_by_id bigint,
    reason "PersonalExportRequestReason" DEFAULT 'manual'::"PersonalExportRequestReason" NOT NULL,
    deletion_due_at timestamp(3) with time zone,
    deletion_request_id bigint,
    locale text DEFAULT 'pt-BR'::text NOT NULL,
    recipients integer DEFAULT 0 NOT NULL,
    sent_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT personal_export_requests_deletion_check CHECK ((((reason = 'deletion'::"PersonalExportRequestReason") AND (deletion_due_at IS NOT NULL) AND (deletion_request_id IS NOT NULL)) OR ((reason = 'manual'::"PersonalExportRequestReason") AND (deletion_due_at IS NULL) AND (deletion_request_id IS NULL))))
);

ALTER TABLE ONLY personal_export_requests FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE personal_export_requests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE personal_export_requests_id_seq OWNED BY personal_export_requests.id;

CREATE TABLE profile_photos (
    id uuid NOT NULL,
    user_id bigint,
    storage "PhotoStorage" NOT NULL,
    small bytea,
    large bytea,
    published_at timestamp(3) with time zone,
    removed_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    objects_deleted_at timestamp(3) with time zone,
    project_id bigint,
    org_id bigint,
    CONSTRAINT profile_photos_bytes_check CHECK ((((storage = 'DATABASE'::"PhotoStorage") AND (small IS NOT NULL) AND (large IS NOT NULL)) OR ((storage = 'BUCKET'::"PhotoStorage") AND (small IS NULL) AND (large IS NULL)))),
    CONSTRAINT profile_photos_one_holder_check CHECK (((user_id IS NULL) <> (project_id IS NULL)))
);

ALTER TABLE ONLY profile_photos FORCE ROW LEVEL SECURITY;

CREATE TABLE project_access_migration_report (
    project_id bigint NOT NULL,
    title text NOT NULL,
    reported_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE project_access_paths (
    project_id bigint NOT NULL,
    ancestor_id bigint NOT NULL,
    depth integer NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY project_access_paths FORCE ROW LEVEL SECURITY;

CREATE TABLE project_members (
    project_id bigint NOT NULL,
    user_id bigint NOT NULL,
    created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY project_members FORCE ROW LEVEL SECURITY;

CREATE TABLE projects (
    id bigint NOT NULL,
    kind "ProjectKind" DEFAULT 'STANDARD'::"ProjectKind" NOT NULL,
    owner_id bigint,
    parent_id bigint,
    title text NOT NULL,
    description text,
    color text,
    sort_order integer DEFAULT 0 NOT NULL,
    is_private boolean DEFAULT false NOT NULL,
    archived_at timestamp(3) without time zone,
    merged_into_id bigint,
    deleted_at timestamp(3) without time zone,
    external_source text,
    external_id text,
    created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) without time zone NOT NULL,
    icon_emoji text,
    icon_id uuid,
    workflow_id bigint NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    number bigint DEFAULT org_number_pending() NOT NULL,
    CONSTRAINT projects_merged_into_not_self_check CHECK ((merged_into_id <> id)),
    CONSTRAINT projects_one_icon_check CHECK (((icon_emoji IS NULL) OR (icon_id IS NULL))),
    CONSTRAINT projects_parent_not_self_check CHECK ((parent_id <> id)),
    CONSTRAINT projects_personal_inbox_shape_check CHECK (((kind <> 'PERSONAL'::"ProjectKind") OR ((owner_id IS NOT NULL) AND is_private AND (parent_id IS NULL))))
);

ALTER TABLE ONLY projects FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE projects_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE projects_id_seq OWNED BY projects.id;

CREATE TABLE push_subscriptions (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    user_agent text,
    locale text DEFAULT 'pt-BR'::text NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    disabled_at timestamp(3) with time zone,
    last_success_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE SEQUENCE push_subscriptions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE push_subscriptions_id_seq OWNED BY push_subscriptions.id;

CREATE TABLE reminders (
    id bigint NOT NULL,
    task_id bigint NOT NULL,
    user_id bigint NOT NULL,
    kind "ReminderKind" NOT NULL,
    remind_at timestamp(3) with time zone,
    relative_to "ReminderAnchor",
    relative_seconds integer,
    created_by_id bigint NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    external_source text,
    external_id text,
    CONSTRAINT reminders_shape_check CHECK ((((kind = 'ABSOLUTE'::"ReminderKind") AND (remind_at IS NOT NULL) AND (relative_to IS NULL) AND (relative_seconds IS NULL)) OR ((kind = 'RELATIVE'::"ReminderKind") AND (remind_at IS NULL) AND (relative_to IS NOT NULL) AND (relative_seconds IS NOT NULL))))
);

ALTER TABLE ONLY reminders FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE reminders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE reminders_id_seq OWNED BY reminders.id;

CREATE TABLE request_usage_daily (
    org_id bigint NOT NULL,
    user_id bigint NOT NULL,
    day date NOT NULL,
    requests bigint DEFAULT 0 NOT NULL,
    refused bigint DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY request_usage_daily FORCE ROW LEVEL SECURITY;

CREATE UNLOGGED TABLE request_windows (
    org_id bigint NOT NULL,
    user_id bigint NOT NULL,
    window_start timestamp(3) with time zone NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    refused integer DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY request_windows FORCE ROW LEVEL SECURITY;

CREATE TABLE resume_command_templates (
    user_id bigint NOT NULL,
    client text NOT NULL,
    template text NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    CONSTRAINT resume_command_templates_client_length CHECK (((char_length(client) >= 1) AND (char_length(client) <= 64))),
    CONSTRAINT resume_command_templates_template_length CHECK (((char_length(template) >= 1) AND (char_length(template) <= 1000)))
);

CREATE TABLE saved_views (
    id bigint NOT NULL,
    owner_id bigint,
    name text NOT NULL,
    slug text NOT NULL,
    filter jsonb NOT NULL,
    sort jsonb DEFAULT '[]'::jsonb NOT NULL,
    group_by "SavedViewGroupBy",
    layout "SavedViewLayout" DEFAULT 'list'::"SavedViewLayout" NOT NULL,
    external_id text,
    deleted_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    external_source text,
    CONSTRAINT saved_views_filter_object_check CHECK ((jsonb_typeof(filter) = 'object'::text)),
    CONSTRAINT saved_views_name_length_check CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 100))),
    CONSTRAINT saved_views_slug_format_check CHECK (((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (char_length(slug) <= 64))),
    CONSTRAINT saved_views_sort_array_check CHECK ((jsonb_typeof(sort) = 'array'::text))
);

ALTER TABLE ONLY saved_views FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE saved_views_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE saved_views_id_seq OWNED BY saved_views.id;

CREATE TABLE signup_codes (
    id bigint NOT NULL,
    email text NOT NULL,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL,
    consumed_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT signup_codes_email_lowercase_check CHECK ((email = lower(email)))
);

CREATE SEQUENCE signup_codes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE signup_codes_id_seq OWNED BY signup_codes.id;

CREATE TABLE task_assignees (
    task_id bigint NOT NULL,
    user_id bigint NOT NULL,
    assigned_by_id bigint,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY task_assignees FORCE ROW LEVEL SECURITY;

CREATE TABLE task_completions (
    id bigint NOT NULL,
    task_id bigint NOT NULL,
    occurrence_due_at timestamp(3) with time zone NOT NULL,
    completed_at timestamp(3) with time zone NOT NULL,
    completed_by_id bigint,
    via "ActorVia" NOT NULL,
    next_due_at timestamp(3) with time zone,
    note text,
    previous_dtstart date NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    next_start_at timestamp(3) with time zone,
    previous_start_at timestamp(3) with time zone,
    recurrence_id bigint,
    preceding_due_at timestamp(3) with time zone,
    had_due_at boolean DEFAULT false NOT NULL,
    seq integer DEFAULT 0 NOT NULL,
    timezone text DEFAULT 'UTC'::text NOT NULL,
    all_day boolean DEFAULT false NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    CONSTRAINT task_completions_next_after_occurrence_check CHECK (((next_due_at IS NULL) OR (next_due_at > occurrence_due_at)))
);

ALTER TABLE ONLY task_completions FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE task_completions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE task_completions_id_seq OWNED BY task_completions.id;

CREATE TABLE task_labels (
    task_id bigint NOT NULL,
    label_id bigint NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL
);

ALTER TABLE ONLY task_labels FORCE ROW LEVEL SECURITY;

CREATE TABLE task_recurrences (
    id bigint NOT NULL,
    task_id bigint NOT NULL,
    rrule text NOT NULL,
    dtstart date NOT NULL,
    timezone text NOT NULL,
    offset_days integer DEFAULT 0 NOT NULL,
    mode "RecurrenceMode" DEFAULT 'CALENDAR'::"RecurrenceMode" NOT NULL,
    shorthand text,
    last_rolled_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    roll_seq integer DEFAULT 0 NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    CONSTRAINT task_recurrences_offset_days_range_check CHECK (((offset_days >= '-366'::integer) AND (offset_days <= 366)))
);

ALTER TABLE ONLY task_recurrences FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE task_recurrences_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE task_recurrences_id_seq OWNED BY task_recurrences.id;

CREATE TABLE task_statuses (
    id bigint NOT NULL,
    name text NOT NULL,
    category "StatusCategory" NOT NULL,
    color text,
    sort_order integer DEFAULT 0 NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    external_id text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    workflow_id bigint NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    external_source text
);

ALTER TABLE ONLY task_statuses FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE task_statuses_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE task_statuses_id_seq OWNED BY task_statuses.id;

CREATE TABLE task_waits (
    id bigint NOT NULL,
    task_id bigint NOT NULL,
    kind "TaskWaitKind" DEFAULT 'REVIEW'::"TaskWaitKind" NOT NULL,
    approver_id bigint,
    requested_by_id bigint NOT NULL,
    requested_via "ActorVia" NOT NULL,
    note text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    resolved_at timestamp(3) with time zone,
    resolved_by_id bigint,
    outcome "TaskWaitOutcome",
    completion_id bigint,
    after_completion_id bigint,
    approver_told_at timestamp(3) with time zone,
    requester_told_at timestamp(3) with time zone,
    on_approve "ReviewOnApprove" DEFAULT 'complete'::"ReviewOnApprove" NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    external_source text,
    external_id text,
    CONSTRAINT task_waits_outcome_with_resolution_check CHECK (((resolved_at IS NULL) = (outcome IS NULL))),
    CONSTRAINT task_waits_review_has_approver_check CHECK (((kind <> 'REVIEW'::"TaskWaitKind") OR (approver_id IS NOT NULL)))
);

ALTER TABLE ONLY task_waits FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE task_waits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE task_waits_id_seq OWNED BY task_waits.id;

CREATE TABLE task_workflows (
    id bigint NOT NULL,
    name text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    external_source text,
    external_id text,
    CONSTRAINT task_workflows_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 100)))
);

ALTER TABLE ONLY task_workflows FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE task_workflows_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE task_workflows_id_seq OWNED BY task_workflows.id;

CREATE TABLE tasks (
    id bigint NOT NULL,
    project_id bigint NOT NULL,
    status_id bigint NOT NULL,
    title text NOT NULL,
    description text,
    description_format "DescriptionFormat" DEFAULT 'MARKDOWN'::"DescriptionFormat" NOT NULL,
    description_text text,
    mention_user_ids bigint[] DEFAULT ARRAY[]::bigint[],
    priority integer DEFAULT 0 NOT NULL,
    start_at timestamp(3) with time zone,
    due_at timestamp(3) with time zone,
    all_day boolean DEFAULT false NOT NULL,
    timezone text NOT NULL,
    done_at timestamp(3) with time zone,
    done_by_id bigint,
    sort_order integer DEFAULT 0 NOT NULL,
    created_by_id bigint NOT NULL,
    created_via "ActorVia" NOT NULL,
    external_source text,
    external_id text,
    deleted_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS ((setweight(to_tsvector('simple'::regconfig, COALESCE(title, ''::text)), 'A'::"char") || setweight(to_tsvector('simple'::regconfig, COALESCE(description_text, ''::text)), 'B'::"char"))) STORED,
    deleted_by_id bigint,
    purge_not_before timestamp(3) with time zone,
    org_id bigint DEFAULT app_org_id() NOT NULL,
    number bigint DEFAULT org_number_pending() NOT NULL,
    imported_author jsonb,
    CONSTRAINT tasks_done_by_requires_done_at_check CHECK (((done_by_id IS NULL) OR (done_at IS NOT NULL))),
    CONSTRAINT tasks_priority_range_check CHECK (((priority >= 0) AND (priority <= 5))),
    CONSTRAINT tasks_title_length_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 500)))
);

ALTER TABLE ONLY tasks FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE tasks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE tasks_id_seq OWNED BY tasks.id;

CREATE TABLE two_factor_challenges (
    id text NOT NULL,
    user_id bigint NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL,
    consumed_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE two_factor_recovery_codes (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    code_hash text NOT NULL,
    used_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE SEQUENCE two_factor_recovery_codes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE two_factor_recovery_codes_id_seq OWNED BY two_factor_recovery_codes.id;

CREATE TABLE users (
    id bigint NOT NULL,
    email text,
    password_hash text,
    name text,
    role "UserRole" DEFAULT 'USER'::"UserRole" NOT NULL,
    last_login_at timestamp(3) without time zone,
    created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) without time zone NOT NULL,
    google_id text,
    deactivated_at timestamp(3) without time zone,
    handle text NOT NULL,
    kind "UserKind" DEFAULT 'HUMAN'::"UserKind" NOT NULL,
    timezone text DEFAULT 'America/Sao_Paulo'::text NOT NULL,
    owner_id bigint,
    is_default_agent boolean DEFAULT false NOT NULL,
    google_picture_url text,
    photo_id uuid,
    passkey_prompt_dismiss_count integer DEFAULT 0 NOT NULL,
    passkey_prompt_dismissed_at timestamp(3) with time zone,
    totp_enabled_at timestamp(3) with time zone,
    totp_last_step integer,
    totp_pending_secret text,
    totp_secret text,
    webauthn_user_handle text,
    last_org_id bigint,
    email_verified_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP,
    pending_password_hash text,
    password_unproven boolean DEFAULT false NOT NULL,
    CONSTRAINT users_agent_has_no_credentials_check CHECK (((kind = 'HUMAN'::"UserKind") OR ((password_hash IS NULL) AND (google_id IS NULL)))),
    CONSTRAINT users_agent_no_second_factor_check CHECK (((kind = 'HUMAN'::"UserKind") OR ((totp_secret IS NULL) AND (totp_pending_secret IS NULL) AND (totp_enabled_at IS NULL) AND (webauthn_user_handle IS NULL)))),
    CONSTRAINT users_email_lowercase_check CHECK (((email IS NULL) OR (email = lower(email)))),
    CONSTRAINT users_handle_format_check CHECK ((handle ~ '^[a-z0-9][a-z0-9._-]{1,31}$'::text)),
    CONSTRAINT users_human_has_email_check CHECK (((kind = 'AGENT'::"UserKind") OR (email IS NOT NULL) OR ((deactivated_at IS NOT NULL) AND (handle ~~ 'excluida-%'::text)))),
    CONSTRAINT users_owner_shape_check CHECK ((((kind = 'HUMAN'::"UserKind") AND (owner_id IS NULL) AND (NOT is_default_agent)) OR ((kind = 'AGENT'::"UserKind") AND (owner_id IS NOT NULL))))
);

CREATE SEQUENCE users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE users_id_seq OWNED BY users.id;

CREATE TABLE webauthn_challenges (
    id text NOT NULL,
    type "WebauthnChallengeType" NOT NULL,
    challenge text NOT NULL,
    user_id bigint NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL,
    two_factor_enabled_at timestamp(3) with time zone
);

CREATE TABLE webauthn_consumed_challenges (
    challenge_hash text NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL
);

ALTER TABLE ONLY access_records ALTER COLUMN id SET DEFAULT nextval('access_records_id_seq'::regclass);

ALTER TABLE ONLY activities ALTER COLUMN id SET DEFAULT nextval('activities_id_seq'::regclass);

ALTER TABLE ONLY agent_sessions ALTER COLUMN id SET DEFAULT nextval('agent_sessions_id_seq'::regclass);

ALTER TABLE ONLY api_keys ALTER COLUMN id SET DEFAULT nextval('api_keys_id_seq'::regclass);

ALTER TABLE ONLY attachment_attempts ALTER COLUMN id SET DEFAULT nextval('attachment_attempts_id_seq'::regclass);

ALTER TABLE ONLY attachments ALTER COLUMN id SET DEFAULT nextval('attachments_id_seq'::regclass);

ALTER TABLE ONLY bug_report_attachments ALTER COLUMN id SET DEFAULT nextval('bug_report_attachments_id_seq'::regclass);

ALTER TABLE ONLY bug_report_deliveries ALTER COLUMN id SET DEFAULT nextval('bug_report_deliveries_id_seq'::regclass);

ALTER TABLE ONLY bug_report_destinations ALTER COLUMN id SET DEFAULT nextval('bug_report_destinations_id_seq'::regclass);

ALTER TABLE ONLY bug_report_messages ALTER COLUMN id SET DEFAULT nextval('bug_report_messages_id_seq'::regclass);

ALTER TABLE ONLY bug_report_reply_submissions ALTER COLUMN id SET DEFAULT nextval('bug_report_reply_submissions_id_seq'::regclass);

ALTER TABLE ONLY bug_report_submissions ALTER COLUMN id SET DEFAULT nextval('bug_report_submissions_id_seq'::regclass);

ALTER TABLE ONLY bug_reports ALTER COLUMN id SET DEFAULT nextval('bug_reports_id_seq'::regclass);

ALTER TABLE ONLY comments ALTER COLUMN id SET DEFAULT nextval('comments_id_seq'::regclass);

ALTER TABLE ONLY deletion_requests ALTER COLUMN id SET DEFAULT nextval('deletion_requests_id_seq'::regclass);

ALTER TABLE ONLY entity_links ALTER COLUMN id SET DEFAULT nextval('entity_links_id_seq'::regclass);

ALTER TABLE ONLY exports ALTER COLUMN id SET DEFAULT nextval('exports_id_seq'::regclass);

ALTER TABLE ONLY idempotency_keys ALTER COLUMN id SET DEFAULT nextval('idempotency_keys_id_seq'::regclass);

ALTER TABLE ONLY imports ALTER COLUMN id SET DEFAULT nextval('imports_id_seq'::regclass);

ALTER TABLE ONLY jobs ALTER COLUMN id SET DEFAULT nextval('jobs_id_seq'::regclass);

ALTER TABLE ONLY labels ALTER COLUMN id SET DEFAULT nextval('labels_id_seq'::regclass);

ALTER TABLE ONLY mcp_oauth_access_tokens ALTER COLUMN id SET DEFAULT nextval('mcp_oauth_access_tokens_id_seq'::regclass);

ALTER TABLE ONLY mcp_oauth_authorization_codes ALTER COLUMN id SET DEFAULT nextval('mcp_oauth_authorization_codes_id_seq'::regclass);

ALTER TABLE ONLY mcp_oauth_client_approvals ALTER COLUMN id SET DEFAULT nextval('mcp_oauth_client_approvals_id_seq'::regclass);

ALTER TABLE ONLY mcp_oauth_clients ALTER COLUMN id SET DEFAULT nextval('mcp_oauth_clients_id_seq'::regclass);

ALTER TABLE ONLY mcp_oauth_pending_authorizations ALTER COLUMN id SET DEFAULT nextval('mcp_oauth_pending_authorizations_id_seq'::regclass);

ALTER TABLE ONLY mcp_oauth_refresh_tokens ALTER COLUMN id SET DEFAULT nextval('mcp_oauth_refresh_tokens_id_seq'::regclass);

ALTER TABLE ONLY notifications ALTER COLUMN id SET DEFAULT nextval('notifications_id_seq'::regclass);

ALTER TABLE ONLY operator_audit ALTER COLUMN id SET DEFAULT nextval('operator_audit_id_seq'::regclass);

ALTER TABLE ONLY organization_invites ALTER COLUMN id SET DEFAULT nextval('organization_invites_id_seq'::regclass);

ALTER TABLE ONLY organizations ALTER COLUMN id SET DEFAULT nextval('organizations_id_seq'::regclass);

ALTER TABLE ONLY password_reset_codes ALTER COLUMN id SET DEFAULT nextval('password_reset_codes_id_seq'::regclass);

ALTER TABLE ONLY personal_export_requests ALTER COLUMN id SET DEFAULT nextval('personal_export_requests_id_seq'::regclass);

ALTER TABLE ONLY projects ALTER COLUMN id SET DEFAULT nextval('projects_id_seq'::regclass);

ALTER TABLE ONLY push_subscriptions ALTER COLUMN id SET DEFAULT nextval('push_subscriptions_id_seq'::regclass);

ALTER TABLE ONLY reminders ALTER COLUMN id SET DEFAULT nextval('reminders_id_seq'::regclass);

ALTER TABLE ONLY saved_views ALTER COLUMN id SET DEFAULT nextval('saved_views_id_seq'::regclass);

ALTER TABLE ONLY signup_codes ALTER COLUMN id SET DEFAULT nextval('signup_codes_id_seq'::regclass);

ALTER TABLE ONLY task_completions ALTER COLUMN id SET DEFAULT nextval('task_completions_id_seq'::regclass);

ALTER TABLE ONLY task_recurrences ALTER COLUMN id SET DEFAULT nextval('task_recurrences_id_seq'::regclass);

ALTER TABLE ONLY task_statuses ALTER COLUMN id SET DEFAULT nextval('task_statuses_id_seq'::regclass);

ALTER TABLE ONLY task_waits ALTER COLUMN id SET DEFAULT nextval('task_waits_id_seq'::regclass);

ALTER TABLE ONLY task_workflows ALTER COLUMN id SET DEFAULT nextval('task_workflows_id_seq'::regclass);

ALTER TABLE ONLY tasks ALTER COLUMN id SET DEFAULT nextval('tasks_id_seq'::regclass);

ALTER TABLE ONLY two_factor_recovery_codes ALTER COLUMN id SET DEFAULT nextval('two_factor_recovery_codes_id_seq'::regclass);

ALTER TABLE ONLY users ALTER COLUMN id SET DEFAULT nextval('users_id_seq'::regclass);

INSERT INTO organizations (id, slug, name) VALUES (1, 'org', 'Organização');
INSERT INTO org_billing (org_id) VALUES (1);
INSERT INTO task_workflows (id, name, is_default, updated_at, org_id) VALUES (1, 'Padrão', true, CURRENT_TIMESTAMP, 1);
INSERT INTO task_statuses (id, name, category, color, sort_order, is_default, updated_at, workflow_id, org_id) VALUES
  (1, 'Backlog', 'BACKLOG', '#94a3b8', 1024, false, CURRENT_TIMESTAMP, 1, 1),
  (2, 'A fazer', 'TODO', '#3b82f6', 2048, true, CURRENT_TIMESTAMP, 1, 1),
  (3, 'Planejando', 'TODO', '#8b5cf6', 3072, false, CURRENT_TIMESTAMP, 1, 1),
  (4, 'Em progresso', 'IN_PROGRESS', '#f59e0b', 4096, false, CURRENT_TIMESTAMP, 1, 1),
  (5, 'Review', 'IN_PROGRESS', '#ec4899', 5120, false, CURRENT_TIMESTAMP, 1, 1),
  (6, 'Concluído', 'DONE', '#22c55e', 6144, false, CURRENT_TIMESTAMP, 1, 1),
  (7, 'Cancelado', 'CANCELED', '#64748b', 7168, false, CURRENT_TIMESTAMP, 1, 1);

PERFORM pg_catalog.setval('organizations_id_seq', 1, true);

PERFORM pg_catalog.setval('task_statuses_id_seq', 7, true);

PERFORM pg_catalog.setval('task_workflows_id_seq', 1, true);

ALTER TABLE ONLY access_records
    ADD CONSTRAINT access_records_pkey PRIMARY KEY (id);

ALTER TABLE ONLY activities
    ADD CONSTRAINT activities_pkey PRIMARY KEY (id);

ALTER TABLE ONLY agent_sessions
    ADD CONSTRAINT agent_sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);

ALTER TABLE ONLY attachment_attempts
    ADD CONSTRAINT attachment_attempts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY attachments
    ADD CONSTRAINT attachments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_report_attachments
    ADD CONSTRAINT bug_report_attachments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_report_deliveries
    ADD CONSTRAINT bug_report_deliveries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_report_destinations
    ADD CONSTRAINT bug_report_destinations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_report_messages
    ADD CONSTRAINT bug_report_messages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_report_reply_submissions
    ADD CONSTRAINT bug_report_reply_submissions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_report_submissions
    ADD CONSTRAINT bug_report_submissions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY bug_reports
    ADD CONSTRAINT bug_reports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY comment_reactions
    ADD CONSTRAINT comment_reactions_pkey PRIMARY KEY (comment_id, user_id, emoji);

ALTER TABLE ONLY comments
    ADD CONSTRAINT comments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY community_grants
    ADD CONSTRAINT community_grants_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY deletion_requests
    ADD CONSTRAINT deletion_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY entity_links
    ADD CONSTRAINT entity_links_pkey PRIMARY KEY (id);

ALTER TABLE ONLY entity_subscriptions
    ADD CONSTRAINT entity_subscriptions_pkey PRIMARY KEY (entity_type, entity_id, user_id);

ALTER TABLE ONLY exports
    ADD CONSTRAINT exports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (id);

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_pkey PRIMARY KEY (import_id, entity_type, entity_id);

ALTER TABLE ONLY imports
    ADD CONSTRAINT imports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY jobs
    ADD CONSTRAINT jobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY labels
    ADD CONSTRAINT labels_pkey PRIMARY KEY (id);

ALTER TABLE ONLY mcp_oauth_access_tokens
    ADD CONSTRAINT mcp_oauth_access_tokens_pkey PRIMARY KEY (id);

ALTER TABLE ONLY mcp_oauth_authorization_codes
    ADD CONSTRAINT mcp_oauth_authorization_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY mcp_oauth_client_approvals
    ADD CONSTRAINT mcp_oauth_client_approvals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY mcp_oauth_clients
    ADD CONSTRAINT mcp_oauth_clients_pkey PRIMARY KEY (id);

ALTER TABLE ONLY mcp_oauth_pending_authorizations
    ADD CONSTRAINT mcp_oauth_pending_authorizations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY mcp_oauth_refresh_tokens
    ADD CONSTRAINT mcp_oauth_refresh_tokens_pkey PRIMARY KEY (id);

ALTER TABLE ONLY notification_preferences
    ADD CONSTRAINT notification_preferences_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY operator_audit
    ADD CONSTRAINT operator_audit_pkey PRIMARY KEY (id);

ALTER TABLE ONLY org_billing
    ADD CONSTRAINT org_billing_pkey PRIMARY KEY (org_id);

ALTER TABLE ONLY org_community_grants
    ADD CONSTRAINT org_community_grants_pkey PRIMARY KEY (org_id);

ALTER TABLE ONLY organization_invites
    ADD CONSTRAINT organization_invites_pkey PRIMARY KEY (id);

ALTER TABLE ONLY organization_members
    ADD CONSTRAINT organization_members_pkey PRIMARY KEY (org_id, user_id);

ALTER TABLE ONLY organization_slugs
    ADD CONSTRAINT organization_slugs_pkey PRIMARY KEY (slug);

ALTER TABLE ONLY organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY passkeys
    ADD CONSTRAINT passkeys_pkey PRIMARY KEY (id);

ALTER TABLE ONLY password_reset_codes
    ADD CONSTRAINT password_reset_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY personal_export_requests
    ADD CONSTRAINT personal_export_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY profile_photos
    ADD CONSTRAINT profile_photos_pkey PRIMARY KEY (id);

ALTER TABLE ONLY project_access_migration_report
    ADD CONSTRAINT project_access_migration_report_pkey PRIMARY KEY (project_id);

ALTER TABLE ONLY project_access_paths
    ADD CONSTRAINT project_access_paths_pkey PRIMARY KEY (project_id, ancestor_id);

ALTER TABLE ONLY project_members
    ADD CONSTRAINT project_members_pkey PRIMARY KEY (project_id, user_id);

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

ALTER TABLE ONLY push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY reminders
    ADD CONSTRAINT reminders_pkey PRIMARY KEY (id);

ALTER TABLE ONLY request_usage_daily
    ADD CONSTRAINT request_usage_daily_pkey PRIMARY KEY (org_id, user_id, day);

ALTER TABLE ONLY request_windows
    ADD CONSTRAINT request_windows_pkey PRIMARY KEY (org_id, user_id, window_start);

ALTER TABLE ONLY resume_command_templates
    ADD CONSTRAINT resume_command_templates_pkey PRIMARY KEY (user_id, client);

ALTER TABLE ONLY saved_views
    ADD CONSTRAINT saved_views_pkey PRIMARY KEY (id);

ALTER TABLE ONLY signup_codes
    ADD CONSTRAINT signup_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY task_assignees
    ADD CONSTRAINT task_assignees_pkey PRIMARY KEY (task_id, user_id);

ALTER TABLE ONLY task_completions
    ADD CONSTRAINT task_completions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY task_labels
    ADD CONSTRAINT task_labels_pkey PRIMARY KEY (task_id, label_id);

ALTER TABLE ONLY task_recurrences
    ADD CONSTRAINT task_recurrences_pkey PRIMARY KEY (id);

ALTER TABLE ONLY task_statuses
    ADD CONSTRAINT task_statuses_pkey PRIMARY KEY (id);

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_pkey PRIMARY KEY (id);

ALTER TABLE ONLY task_workflows
    ADD CONSTRAINT task_workflows_pkey PRIMARY KEY (id);

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY two_factor_challenges
    ADD CONSTRAINT two_factor_challenges_pkey PRIMARY KEY (id);

ALTER TABLE ONLY two_factor_recovery_codes
    ADD CONSTRAINT two_factor_recovery_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY webauthn_challenges
    ADD CONSTRAINT webauthn_challenges_pkey PRIMARY KEY (id);

ALTER TABLE ONLY webauthn_consumed_challenges
    ADD CONSTRAINT webauthn_consumed_challenges_pkey PRIMARY KEY (challenge_hash);

CREATE INDEX access_records_occurred_at_idx ON access_records USING btree (occurred_at);

CREATE INDEX access_records_user_id_occurred_at_idx ON access_records USING btree (user_id, occurred_at);

CREATE INDEX activities_actor_key_id_idx ON activities USING btree (actor_key_id) WHERE (actor_key_id IS NOT NULL);

CREATE INDEX activities_entity_type_entity_id_id_idx ON activities USING btree (entity_type, entity_id, id);

CREATE INDEX activities_pending_idx ON activities USING btree (id) WHERE (dispatched_at IS NULL);

CREATE UNIQUE INDEX agent_sessions_org_id_agent_id_client_session_id_task_id_key ON agent_sessions USING btree (org_id, agent_id, client, session_id, task_id);

CREATE UNIQUE INDEX agent_sessions_org_id_id_key ON agent_sessions USING btree (org_id, id);

CREATE INDEX agent_sessions_org_id_owner_id_session_id_idx ON agent_sessions USING btree (org_id, owner_id, session_id);

CREATE INDEX agent_sessions_org_id_task_id_owner_id_idx ON agent_sessions USING btree (org_id, task_id, owner_id);

CREATE INDEX api_keys_org_id_live_idx ON api_keys USING btree (org_id, expires_at) WHERE (revoked_at IS NULL);

CREATE UNIQUE INDEX api_keys_token_hash_key ON api_keys USING btree (token_hash);

CREATE INDEX api_keys_user_id_idx ON api_keys USING btree (user_id);

CREATE INDEX attachment_attempts_attachment_id_idx ON attachment_attempts USING btree (attachment_id);

CREATE UNIQUE INDEX attachment_attempts_key_key ON attachment_attempts USING btree (key);

CREATE INDEX attachments_deleted_at_idx ON attachments USING btree (deleted_at);

CREATE UNIQUE INDEX attachments_org_id_external_source_external_id_key ON attachments USING btree (org_id, external_source, external_id);

CREATE INDEX attachments_status_created_at_idx ON attachments USING btree (status, created_at);

CREATE UNIQUE INDEX attachments_storage_key_key ON attachments USING btree (storage_key);

CREATE INDEX attachments_swept_at_idx ON attachments USING btree (swept_at);

CREATE INDEX attachments_task_id_id_idx ON attachments USING btree (task_id, id);

CREATE UNIQUE INDEX attachments_upload_key_key ON attachments USING btree (upload_key);

CREATE INDEX bug_report_attachments_message_id_idx ON bug_report_attachments USING btree (message_id);

CREATE INDEX bug_report_attachments_report_id_idx ON bug_report_attachments USING btree (report_id);

CREATE INDEX bug_report_deliveries_report_id_idx ON bug_report_deliveries USING btree (report_id);

CREATE INDEX bug_report_messages_author_id_created_at_idx ON bug_report_messages USING btree (author_id, created_at);

CREATE UNIQUE INDEX bug_report_messages_org_id_id_key ON bug_report_messages USING btree (org_id, id);

CREATE INDEX bug_report_messages_report_id_created_at_idx ON bug_report_messages USING btree (report_id, created_at);

CREATE INDEX bug_report_reply_submissions_created_at_idx ON bug_report_reply_submissions USING btree (created_at);

CREATE INDEX bug_report_reply_submissions_reporter_id_created_at_idx ON bug_report_reply_submissions USING btree (reporter_id, created_at);

CREATE INDEX bug_report_submissions_created_at_idx ON bug_report_submissions USING btree (created_at);

CREATE INDEX bug_report_submissions_mcp_client_id_created_at_idx ON bug_report_submissions USING btree (mcp_client_id, created_at);

CREATE INDEX bug_report_submissions_reporter_id_created_at_idx ON bug_report_submissions USING btree (reporter_id, created_at);

CREATE INDEX bug_reports_created_at_id_idx ON bug_reports USING btree (created_at, id);

CREATE INDEX bug_reports_org_id_created_at_id_idx ON bug_reports USING btree (org_id, created_at, id);

CREATE UNIQUE INDEX bug_reports_org_id_id_key ON bug_reports USING btree (org_id, id);

CREATE INDEX bug_reports_org_id_reporter_id_id_idx ON bug_reports USING btree (org_id, reporter_id, id);

CREATE INDEX bug_reports_status_created_at_idx ON bug_reports USING btree (status, created_at);

CREATE INDEX comments_entity_type_entity_id_id_idx ON comments USING btree (entity_type, entity_id, id);

CREATE UNIQUE INDEX comments_org_id_external_id_key ON comments USING btree (org_id, external_id) WHERE (external_source IS NULL);

CREATE UNIQUE INDEX comments_org_id_external_source_external_id_key ON comments USING btree (org_id, external_source, external_id);

CREATE UNIQUE INDEX comments_org_id_id_key ON comments USING btree (org_id, id);

CREATE INDEX comments_parent_id_id_idx ON comments USING btree (parent_id, id);

CREATE INDEX deletion_requests_due_at_idx ON deletion_requests USING btree (due_at) WHERE ((canceled_at IS NULL) AND (executed_at IS NULL));

CREATE UNIQUE INDEX deletion_requests_open_org_key ON deletion_requests USING btree (org_id) WHERE ((subject = 'organization'::"DeletionSubject") AND (canceled_at IS NULL) AND (executed_at IS NULL));

CREATE UNIQUE INDEX deletion_requests_open_user_key ON deletion_requests USING btree (user_id) WHERE ((subject = 'account'::"DeletionSubject") AND (canceled_at IS NULL) AND (executed_at IS NULL));

CREATE INDEX deletion_requests_settled_at_idx ON deletion_requests USING btree (settled_at DESC, id DESC) WHERE (settled_at IS NOT NULL);

CREATE UNIQUE INDEX entity_links_from_type_from_id_to_type_to_id_kind_key ON entity_links USING btree (from_type, from_id, to_type, to_id, kind);

CREATE INDEX entity_links_to_type_to_id_idx ON entity_links USING btree (to_type, to_id);

CREATE INDEX entity_subscriptions_user_id_idx ON entity_subscriptions USING btree (user_id);

CREATE INDEX exports_org_id_created_at_idx ON exports USING btree (org_id, created_at);

CREATE INDEX exports_status_expires_at_idx ON exports USING btree (status, expires_at);

CREATE INDEX exports_uncleaned_idx ON exports USING btree (id) WHERE (cleaned_at IS NULL);

CREATE UNIQUE INDEX exports_unfinished_key ON exports USING btree (org_id, scope, requested_by_id) WHERE (status = ANY (ARRAY['PENDING'::"ExportStatus", 'RUNNING'::"ExportStatus"]));

CREATE UNIQUE INDEX exports_uuid_key ON exports USING btree (uuid);

CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys USING btree (expires_at);

CREATE UNIQUE INDEX idempotency_keys_org_id_principal_user_id_key_key ON idempotency_keys USING btree (org_id, principal_user_id, key);

CREATE INDEX import_items_entity_idx ON import_items USING btree (entity_type, entity_id);

CREATE UNIQUE INDEX imports_applying_key ON imports USING btree (org_id) WHERE (status = 'APPLYING'::"ImportStatus");

CREATE INDEX imports_org_id_created_at_idx ON imports USING btree (org_id, created_at);

CREATE UNIQUE INDEX imports_uuid_key ON imports USING btree (uuid);

CREATE UNIQUE INDEX jobs_kind_dedupe_key_key ON jobs USING btree (kind, dedupe_key);

CREATE INDEX jobs_status_run_at_idx ON jobs USING btree (status, run_at);

CREATE UNIQUE INDEX labels_org_id_id_key ON labels USING btree (org_id, id);

CREATE UNIQUE INDEX labels_title_lower_key ON labels USING btree (org_id, lower(title));

CREATE INDEX mcp_oauth_access_tokens_agent_id_client_id_idx ON mcp_oauth_access_tokens USING btree (agent_id, client_id);

CREATE INDEX mcp_oauth_access_tokens_client_id_live_idx ON mcp_oauth_access_tokens USING btree (client_id, created_at DESC) WHERE (revoked_at IS NULL);

CREATE INDEX mcp_oauth_access_tokens_expires_at_idx ON mcp_oauth_access_tokens USING btree (expires_at);

CREATE UNIQUE INDEX mcp_oauth_access_tokens_token_hash_key ON mcp_oauth_access_tokens USING btree (token_hash);

CREATE INDEX mcp_oauth_authorization_codes_agent_id_client_id_idx ON mcp_oauth_authorization_codes USING btree (agent_id, client_id);

CREATE UNIQUE INDEX mcp_oauth_authorization_codes_code_hash_key ON mcp_oauth_authorization_codes USING btree (code_hash);

CREATE INDEX mcp_oauth_authorization_codes_expires_at_idx ON mcp_oauth_authorization_codes USING btree (expires_at);

CREATE INDEX mcp_oauth_client_approvals_client_id_idx ON mcp_oauth_client_approvals USING btree (client_id);

CREATE UNIQUE INDEX mcp_oauth_client_approvals_org_id_agent_id_client_id_resour_key ON mcp_oauth_client_approvals USING btree (org_id, agent_id, client_id, resource);

CREATE UNIQUE INDEX mcp_oauth_clients_client_id_key ON mcp_oauth_clients USING btree (client_id);

CREATE INDEX mcp_oauth_clients_created_at_id_idx ON mcp_oauth_clients USING btree (created_at, id);

CREATE INDEX mcp_oauth_pending_authorizations_expires_at_idx ON mcp_oauth_pending_authorizations USING btree (expires_at);

CREATE UNIQUE INDEX mcp_oauth_pending_authorizations_request_hash_key ON mcp_oauth_pending_authorizations USING btree (request_hash);

CREATE INDEX mcp_oauth_refresh_tokens_agent_id_client_id_idx ON mcp_oauth_refresh_tokens USING btree (agent_id, client_id);

CREATE INDEX mcp_oauth_refresh_tokens_expires_at_idx ON mcp_oauth_refresh_tokens USING btree (expires_at);

CREATE UNIQUE INDEX mcp_oauth_refresh_tokens_token_hash_key ON mcp_oauth_refresh_tokens USING btree (token_hash);

CREATE INDEX notifications_comment_id_idx ON notifications USING btree (((payload ->> 'commentId'::text))) WHERE (payload ? 'commentId'::text);

CREATE UNIQUE INDEX notifications_dedupe_key_key ON notifications USING btree (dedupe_key);

CREATE INDEX notifications_unread_idx ON notifications USING btree (user_id, channel) WHERE ((read_at IS NULL) AND (archived_at IS NULL));

CREATE INDEX notifications_user_id_channel_id_idx ON notifications USING btree (user_id, channel, id);

CREATE INDEX operator_audit_org_id_id_idx ON operator_audit USING btree (org_id, id);

CREATE INDEX org_community_grants_grantor_id_idx ON org_community_grants USING btree (grantor_id);

CREATE UNIQUE INDEX org_community_grants_one_standing_per_grantor ON org_community_grants USING btree (grantor_id) WHERE (ended_at IS NULL);

CREATE UNIQUE INDEX organization_invites_open_key ON organization_invites USING btree (org_id, email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));

CREATE INDEX organization_invites_org_id_created_at_idx ON organization_invites USING btree (org_id, created_at);

CREATE UNIQUE INDEX organization_invites_token_hash_key ON organization_invites USING btree (token_hash);

CREATE INDEX organization_members_user_id_idx ON organization_members USING btree (user_id);

CREATE INDEX organization_slugs_org_id_idx ON organization_slugs USING btree (org_id);

CREATE UNIQUE INDEX organizations_slug_key ON organizations USING btree (slug);

CREATE UNIQUE INDEX organizations_uuid_key ON organizations USING btree (uuid);

CREATE INDEX passkeys_user_id_idx ON passkeys USING btree (user_id);

CREATE INDEX password_reset_codes_user_id_created_at_idx ON password_reset_codes USING btree (user_id, created_at);

CREATE INDEX personal_export_requests_org_id_id_idx ON personal_export_requests USING btree (org_id, id);

CREATE UNIQUE INDEX personal_export_requests_uuid_key ON personal_export_requests USING btree (uuid);

CREATE INDEX profile_photos_project_id_idx ON profile_photos USING btree (project_id);

CREATE INDEX profile_photos_user_id_idx ON profile_photos USING btree (user_id);

CREATE INDEX project_access_paths_ancestor_id_idx ON project_access_paths USING btree (ancestor_id);

CREATE INDEX project_members_user_id_idx ON project_members USING btree (user_id);

CREATE UNIQUE INDEX projects_icon_id_key ON projects USING btree (icon_id);

CREATE INDEX projects_merged_into_id_idx ON projects USING btree (merged_into_id) WHERE (merged_into_id IS NOT NULL);

CREATE UNIQUE INDEX projects_org_id_external_source_external_id_key ON projects USING btree (org_id, external_source, external_id);

CREATE UNIQUE INDEX projects_org_id_id_key ON projects USING btree (org_id, id);

CREATE UNIQUE INDEX projects_org_id_number_key ON projects USING btree (org_id, number);

CREATE INDEX projects_owner_id_idx ON projects USING btree (owner_id);

CREATE INDEX projects_parent_id_sort_order_idx ON projects USING btree (parent_id, sort_order);

CREATE UNIQUE INDEX projects_personal_org_owner_key ON projects USING btree (org_id, owner_id) WHERE (kind = 'PERSONAL'::"ProjectKind");

CREATE INDEX projects_workflow_id_idx ON projects USING btree (workflow_id);

CREATE UNIQUE INDEX push_subscriptions_endpoint_key ON push_subscriptions USING btree (endpoint);

CREATE INDEX push_subscriptions_user_id_idx ON push_subscriptions USING btree (user_id);

CREATE UNIQUE INDEX reminders_org_id_external_source_external_id_key ON reminders USING btree (org_id, external_source, external_id);

CREATE INDEX reminders_task_id_idx ON reminders USING btree (task_id);

CREATE UNIQUE INDEX saved_views_org_id_external_id_key ON saved_views USING btree (org_id, external_id) WHERE (external_source IS NULL);

CREATE UNIQUE INDEX saved_views_org_id_external_source_external_id_key ON saved_views USING btree (org_id, external_source, external_id);

CREATE INDEX saved_views_owner_id_idx ON saved_views USING btree (owner_id);

CREATE UNIQUE INDEX saved_views_owner_id_slug_key ON saved_views USING btree (org_id, owner_id, slug) NULLS NOT DISTINCT WHERE (deleted_at IS NULL);

CREATE INDEX signup_codes_created_at_idx ON signup_codes USING btree (created_at);

CREATE INDEX signup_codes_email_created_at_idx ON signup_codes USING btree (email, created_at);

CREATE INDEX task_assignees_user_id_idx ON task_assignees USING btree (user_id);

CREATE UNIQUE INDEX task_completions_recurrence_id_seq_key ON task_completions USING btree (recurrence_id, seq);

CREATE INDEX task_completions_task_id_completed_at_idx ON task_completions USING btree (task_id, completed_at);

CREATE UNIQUE INDEX task_completions_task_id_occurrence_due_at_key ON task_completions USING btree (task_id, occurrence_due_at);

CREATE INDEX task_labels_label_id_idx ON task_labels USING btree (label_id);

CREATE UNIQUE INDEX task_recurrences_org_id_task_id_key ON task_recurrences USING btree (org_id, task_id);

CREATE UNIQUE INDEX task_recurrences_task_id_key ON task_recurrences USING btree (task_id);

CREATE UNIQUE INDEX task_statuses_org_id_external_id_key ON task_statuses USING btree (org_id, external_id) WHERE (external_source IS NULL);

CREATE UNIQUE INDEX task_statuses_org_id_external_source_external_id_key ON task_statuses USING btree (org_id, external_source, external_id);

CREATE UNIQUE INDEX task_statuses_org_id_id_key ON task_statuses USING btree (org_id, id);

CREATE UNIQUE INDEX task_statuses_single_default_key ON task_statuses USING btree (workflow_id) WHERE is_default;

CREATE INDEX task_statuses_workflow_id_sort_order_idx ON task_statuses USING btree (workflow_id, sort_order);

CREATE INDEX task_waits_approver_id_idx ON task_waits USING btree (approver_id);

CREATE UNIQUE INDEX task_waits_completion_id_key ON task_waits USING btree (completion_id);

CREATE UNIQUE INDEX task_waits_open_task_key ON task_waits USING btree (task_id) WHERE (resolved_at IS NULL);

CREATE UNIQUE INDEX task_waits_org_id_external_source_external_id_key ON task_waits USING btree (org_id, external_source, external_id);

CREATE INDEX task_waits_requested_by_id_idx ON task_waits USING btree (requested_by_id);

CREATE INDEX task_waits_task_id_idx ON task_waits USING btree (task_id);

CREATE UNIQUE INDEX task_workflows_org_id_external_source_external_id_key ON task_workflows USING btree (org_id, external_source, external_id);

CREATE UNIQUE INDEX task_workflows_org_id_id_key ON task_workflows USING btree (org_id, id);

CREATE UNIQUE INDEX task_workflows_single_default_key ON task_workflows USING btree (org_id) WHERE is_default;

CREATE INDEX tasks_open_due_at_idx ON tasks USING btree (due_at) WHERE ((done_at IS NULL) AND (deleted_at IS NULL));

CREATE INDEX tasks_open_start_at_idx ON tasks USING btree (start_at) WHERE ((done_at IS NULL) AND (deleted_at IS NULL));

CREATE UNIQUE INDEX tasks_org_id_external_source_external_id_key ON tasks USING btree (org_id, external_source, external_id);

CREATE UNIQUE INDEX tasks_org_id_id_key ON tasks USING btree (org_id, id);

CREATE UNIQUE INDEX tasks_org_id_number_key ON tasks USING btree (org_id, number);

CREATE INDEX tasks_project_id_status_id_sort_order_idx ON tasks USING btree (project_id, status_id, sort_order);

CREATE INDEX tasks_search_vector_idx ON tasks USING gin (search_vector);

CREATE INDEX tasks_trash_idx ON tasks USING btree (deleted_at);

CREATE INDEX two_factor_challenges_user_id_created_at_idx ON two_factor_challenges USING btree (user_id, created_at);

CREATE UNIQUE INDEX two_factor_recovery_codes_user_id_code_hash_key ON two_factor_recovery_codes USING btree (user_id, code_hash);

CREATE UNIQUE INDEX users_default_agent_owner_key ON users USING btree (owner_id) WHERE is_default_agent;

CREATE UNIQUE INDEX users_email_key ON users USING btree (email);

CREATE UNIQUE INDEX users_google_id_key ON users USING btree (google_id);

CREATE UNIQUE INDEX users_handle_key ON users USING btree (handle);

CREATE INDEX users_owner_id_idx ON users USING btree (owner_id);

CREATE INDEX users_pending_idx ON users USING btree (created_at) WHERE (email_verified_at IS NULL);

CREATE UNIQUE INDEX users_photo_id_key ON users USING btree (photo_id);

CREATE UNIQUE INDEX users_webauthn_user_handle_key ON users USING btree (webauthn_user_handle);

CREATE INDEX webauthn_challenges_expires_at_idx ON webauthn_challenges USING btree (expires_at);

CREATE INDEX webauthn_consumed_challenges_expires_at_idx ON webauthn_consumed_challenges USING btree (expires_at);

CREATE TRIGGER activities_entity_org BEFORE INSERT OR UPDATE OF org_id, entity_type, entity_id ON activities FOR EACH ROW EXECUTE FUNCTION assert_entity_org('entity_type', 'entity_id');

CREATE TRIGGER activities_fill_entity_number BEFORE INSERT ON activities FOR EACH ROW EXECUTE FUNCTION fill_entity_number();

CREATE TRIGGER attachment_attempts_ref_org BEFORE INSERT ON attachment_attempts FOR EACH ROW EXECUTE FUNCTION assert_row_org('attachment_id', 'attachments');

CREATE TRIGGER attachments_ref_org BEFORE INSERT ON attachments FOR EACH ROW EXECUTE FUNCTION assert_row_org('task_id', 'tasks');

CREATE TRIGGER attachments_storage_bytes AFTER INSERT OR DELETE OR UPDATE OF status, object_deleted_at, size, org_id ON attachments FOR EACH ROW EXECUTE FUNCTION attachments_storage_bytes();

CREATE TRIGGER comments_entity_org BEFORE INSERT OR UPDATE OF org_id, entity_type, entity_id ON comments FOR EACH ROW EXECUTE FUNCTION assert_entity_org('entity_type', 'entity_id');

CREATE TRIGGER comments_parent_is_root BEFORE INSERT OR UPDATE OF parent_id, entity_type, entity_id ON comments FOR EACH ROW EXECUTE FUNCTION comments_parent_is_root();

CREATE TRIGGER comments_updated_at_advances BEFORE UPDATE ON comments FOR EACH ROW EXECUTE FUNCTION comments_updated_at_advances();

CREATE TRIGGER entity_links_entity_org BEFORE INSERT OR UPDATE OF org_id, from_type, from_id, to_type, to_id ON entity_links FOR EACH ROW EXECUTE FUNCTION assert_entity_org('from_type', 'from_id', 'to_type', 'to_id');

CREATE TRIGGER entity_subscriptions_entity_org BEFORE INSERT OR UPDATE OF org_id, entity_type, entity_id ON entity_subscriptions FOR EACH ROW EXECUTE FUNCTION assert_entity_org('entity_type', 'entity_id');

CREATE TRIGGER jobs_reminder_org BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_reminder_org();

CREATE TRIGGER notifications_entity_org BEFORE INSERT OR UPDATE OF org_id, entity_type, entity_id ON notifications FOR EACH ROW EXECUTE FUNCTION assert_entity_org('entity_type', 'entity_id');

CREATE TRIGGER notifications_fill_entity_number BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fill_entity_number();

CREATE TRIGGER organization_members_human_check BEFORE INSERT OR UPDATE OF user_id ON organization_members FOR EACH ROW EXECUTE FUNCTION organization_members_human_check();

CREATE CONSTRAINT TRIGGER organization_members_owner_check AFTER DELETE OR UPDATE ON organization_members DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION organization_members_owner_check();

CREATE TRIGGER organization_slugs_slug_free BEFORE INSERT OR UPDATE ON organization_slugs FOR EACH ROW EXECUTE FUNCTION assert_slug_free();

CREATE TRIGGER organizations_billing_row AFTER INSERT ON organizations FOR EACH ROW EXECUTE FUNCTION organizations_billing_row();

CREATE TRIGGER organizations_slug_format BEFORE INSERT OR UPDATE OF slug ON organizations FOR EACH ROW EXECUTE FUNCTION organizations_slug_format();

CREATE TRIGGER organizations_slug_free BEFORE INSERT OR UPDATE OF slug ON organizations FOR EACH ROW EXECUTE FUNCTION assert_slug_free();

CREATE TRIGGER organizations_slug_rollout_alias AFTER INSERT ON organizations FOR EACH ROW EXECUTE FUNCTION organizations_slug_rollout_alias();

CREATE TRIGGER organizations_uuid_immutable BEFORE UPDATE OF uuid ON organizations FOR EACH ROW EXECUTE FUNCTION organizations_uuid_immutable();

CREATE TRIGGER profile_photos_ref_org BEFORE INSERT OR UPDATE OF org_id, project_id ON profile_photos FOR EACH ROW EXECUTE FUNCTION assert_row_org('project_id', 'projects');

CREATE TRIGGER project_access_on_insert AFTER INSERT ON projects REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION project_access_on_insert();

CREATE TRIGGER project_access_on_update AFTER UPDATE ON projects REFERENCING OLD TABLE AS previous NEW TABLE AS updated FOR EACH STATEMENT EXECUTE FUNCTION project_access_on_update();

CREATE TRIGGER projects_assign_number BEFORE INSERT ON projects FOR EACH ROW EXECUTE FUNCTION assign_project_number();

CREATE TRIGGER projects_ref_org BEFORE INSERT OR UPDATE OF org_id, merged_into_id, icon_id ON projects FOR EACH ROW EXECUTE FUNCTION assert_row_org('merged_into_id', 'projects', 'icon_id', 'profile_photos');

CREATE CONSTRAINT TRIGGER projects_status_workflow_check AFTER UPDATE OF workflow_id ON projects DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION task_status_workflow_check();

CREATE TRIGGER task_completions_ref_org BEFORE INSERT OR UPDATE OF org_id, recurrence_id ON task_completions FOR EACH ROW EXECUTE FUNCTION assert_row_org('recurrence_id', 'task_recurrences');

CREATE TRIGGER task_statuses_workflow_immutable BEFORE UPDATE OF workflow_id ON task_statuses FOR EACH ROW EXECUTE FUNCTION task_status_workflow_immutable();

CREATE TRIGGER task_waits_ref_org BEFORE INSERT OR UPDATE OF org_id, completion_id ON task_waits FOR EACH ROW EXECUTE FUNCTION assert_row_org('completion_id', 'task_completions');

CREATE TRIGGER tasks_assign_number BEFORE INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION assign_task_number();

CREATE CONSTRAINT TRIGGER tasks_status_workflow_check AFTER INSERT OR UPDATE OF status_id, project_id ON tasks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION task_status_workflow_check();

CREATE TRIGGER tasks_updated_at_advances BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_updated_at_advances();

ALTER TABLE ONLY activities
    ADD CONSTRAINT activities_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY activities
    ADD CONSTRAINT activities_actor_key_id_fkey FOREIGN KEY (actor_key_id) REFERENCES api_keys(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY activities
    ADD CONSTRAINT activities_actor_oauth_client_id_fkey FOREIGN KEY (actor_oauth_client_id) REFERENCES mcp_oauth_clients(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY activities
    ADD CONSTRAINT activities_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY agent_sessions
    ADD CONSTRAINT agent_sessions_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY agent_sessions
    ADD CONSTRAINT agent_sessions_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY agent_sessions
    ADD CONSTRAINT agent_sessions_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY agent_sessions
    ADD CONSTRAINT agent_sessions_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY attachment_attempts
    ADD CONSTRAINT attachment_attempts_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY attachments
    ADD CONSTRAINT attachments_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY attachments
    ADD CONSTRAINT attachments_uploaded_by_id_fkey FOREIGN KEY (uploaded_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY bug_report_attachments
    ADD CONSTRAINT bug_report_attachments_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY bug_report_attachments
    ADD CONSTRAINT bug_report_attachments_org_id_message_id_fkey FOREIGN KEY (org_id, message_id) REFERENCES bug_report_messages(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_report_attachments
    ADD CONSTRAINT bug_report_attachments_org_id_report_id_fkey FOREIGN KEY (org_id, report_id) REFERENCES bug_reports(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_report_deliveries
    ADD CONSTRAINT bug_report_deliveries_destination_id_fkey FOREIGN KEY (destination_id) REFERENCES bug_report_destinations(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_report_deliveries
    ADD CONSTRAINT bug_report_deliveries_report_id_fkey FOREIGN KEY (report_id) REFERENCES bug_reports(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_report_messages
    ADD CONSTRAINT bug_report_messages_author_id_fkey FOREIGN KEY (author_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY bug_report_messages
    ADD CONSTRAINT bug_report_messages_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY bug_report_messages
    ADD CONSTRAINT bug_report_messages_org_id_report_id_fkey FOREIGN KEY (org_id, report_id) REFERENCES bug_reports(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_report_reply_submissions
    ADD CONSTRAINT bug_report_reply_submissions_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY bug_report_reply_submissions
    ADD CONSTRAINT bug_report_reply_submissions_reporter_id_fkey FOREIGN KEY (reporter_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_report_submissions
    ADD CONSTRAINT bug_report_submissions_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY bug_report_submissions
    ADD CONSTRAINT bug_report_submissions_reporter_id_fkey FOREIGN KEY (reporter_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY bug_reports
    ADD CONSTRAINT bug_reports_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY bug_reports
    ADD CONSTRAINT bug_reports_reporter_id_fkey FOREIGN KEY (reporter_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY comment_reactions
    ADD CONSTRAINT comment_reactions_org_id_comment_id_fkey FOREIGN KEY (org_id, comment_id) REFERENCES comments(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY comment_reactions
    ADD CONSTRAINT comment_reactions_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY comment_reactions
    ADD CONSTRAINT comment_reactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY comments
    ADD CONSTRAINT comments_author_id_fkey FOREIGN KEY (author_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY comments
    ADD CONSTRAINT comments_edited_by_id_fkey FOREIGN KEY (edited_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY comments
    ADD CONSTRAINT comments_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY comments
    ADD CONSTRAINT comments_org_id_parent_id_fkey FOREIGN KEY (org_id, parent_id) REFERENCES comments(org_id, id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY community_grants
    ADD CONSTRAINT community_grants_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY entity_links
    ADD CONSTRAINT entity_links_created_by_id_fkey FOREIGN KEY (created_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY entity_links
    ADD CONSTRAINT entity_links_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY entity_subscriptions
    ADD CONSTRAINT entity_subscriptions_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY entity_subscriptions
    ADD CONSTRAINT entity_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY exports
    ADD CONSTRAINT exports_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY exports
    ADD CONSTRAINT exports_person_id_fkey FOREIGN KEY (person_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY exports
    ADD CONSTRAINT exports_requested_by_id_fkey FOREIGN KEY (requested_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY idempotency_keys
    ADD CONSTRAINT idempotency_keys_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY idempotency_keys
    ADD CONSTRAINT idempotency_keys_principal_user_id_fkey FOREIGN KEY (principal_user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_import_id_fkey FOREIGN KEY (import_id) REFERENCES imports(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY imports
    ADD CONSTRAINT imports_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY imports
    ADD CONSTRAINT imports_person_id_fkey FOREIGN KEY (person_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY imports
    ADD CONSTRAINT imports_requested_by_id_fkey FOREIGN KEY (requested_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY jobs
    ADD CONSTRAINT jobs_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY labels
    ADD CONSTRAINT labels_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY mcp_oauth_access_tokens
    ADD CONSTRAINT mcp_oauth_access_tokens_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_access_tokens
    ADD CONSTRAINT mcp_oauth_access_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES mcp_oauth_clients(client_id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_access_tokens
    ADD CONSTRAINT mcp_oauth_access_tokens_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY mcp_oauth_authorization_codes
    ADD CONSTRAINT mcp_oauth_authorization_codes_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_authorization_codes
    ADD CONSTRAINT mcp_oauth_authorization_codes_client_id_fkey FOREIGN KEY (client_id) REFERENCES mcp_oauth_clients(client_id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_authorization_codes
    ADD CONSTRAINT mcp_oauth_authorization_codes_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY mcp_oauth_client_approvals
    ADD CONSTRAINT mcp_oauth_client_approvals_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_client_approvals
    ADD CONSTRAINT mcp_oauth_client_approvals_client_id_fkey FOREIGN KEY (client_id) REFERENCES mcp_oauth_clients(client_id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_client_approvals
    ADD CONSTRAINT mcp_oauth_client_approvals_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY mcp_oauth_pending_authorizations
    ADD CONSTRAINT mcp_oauth_pending_authorizations_client_id_fkey FOREIGN KEY (client_id) REFERENCES mcp_oauth_clients(client_id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_pending_authorizations
    ADD CONSTRAINT mcp_oauth_pending_authorizations_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY mcp_oauth_pending_authorizations
    ADD CONSTRAINT mcp_oauth_pending_authorizations_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_refresh_tokens
    ADD CONSTRAINT mcp_oauth_refresh_tokens_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_refresh_tokens
    ADD CONSTRAINT mcp_oauth_refresh_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES mcp_oauth_clients(client_id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY mcp_oauth_refresh_tokens
    ADD CONSTRAINT mcp_oauth_refresh_tokens_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY notification_preferences
    ADD CONSTRAINT notification_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY notifications
    ADD CONSTRAINT notifications_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY notifications
    ADD CONSTRAINT notifications_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY notifications
    ADD CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY org_billing
    ADD CONSTRAINT org_billing_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY org_community_grants
    ADD CONSTRAINT org_community_grants_grantor_id_fkey FOREIGN KEY (grantor_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY org_community_grants
    ADD CONSTRAINT org_community_grants_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY organization_invites
    ADD CONSTRAINT organization_invites_accepted_by_id_fkey FOREIGN KEY (accepted_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY organization_invites
    ADD CONSTRAINT organization_invites_invited_by_id_fkey FOREIGN KEY (invited_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY organization_invites
    ADD CONSTRAINT organization_invites_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY organization_members
    ADD CONSTRAINT organization_members_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY organization_members
    ADD CONSTRAINT organization_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY organization_slugs
    ADD CONSTRAINT organization_slugs_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY passkeys
    ADD CONSTRAINT passkeys_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY password_reset_codes
    ADD CONSTRAINT password_reset_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY personal_export_requests
    ADD CONSTRAINT personal_export_requests_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY personal_export_requests
    ADD CONSTRAINT personal_export_requests_requested_by_id_fkey FOREIGN KEY (requested_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY profile_photos
    ADD CONSTRAINT profile_photos_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY profile_photos
    ADD CONSTRAINT profile_photos_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY profile_photos
    ADD CONSTRAINT profile_photos_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY project_access_paths
    ADD CONSTRAINT project_access_paths_org_id_ancestor_id_fkey FOREIGN KEY (org_id, ancestor_id) REFERENCES projects(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY project_access_paths
    ADD CONSTRAINT project_access_paths_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY project_access_paths
    ADD CONSTRAINT project_access_paths_org_id_project_id_fkey FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY project_members
    ADD CONSTRAINT project_members_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY project_members
    ADD CONSTRAINT project_members_org_id_project_id_fkey FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY project_members
    ADD CONSTRAINT project_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_icon_id_fkey FOREIGN KEY (icon_id) REFERENCES profile_photos(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_merged_into_id_fkey FOREIGN KEY (merged_into_id) REFERENCES projects(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_org_id_parent_id_fkey FOREIGN KEY (org_id, parent_id) REFERENCES projects(org_id, id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_org_id_workflow_id_fkey FOREIGN KEY (org_id, workflow_id) REFERENCES task_workflows(org_id, id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY push_subscriptions
    ADD CONSTRAINT push_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY reminders
    ADD CONSTRAINT reminders_created_by_id_fkey FOREIGN KEY (created_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY reminders
    ADD CONSTRAINT reminders_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY reminders
    ADD CONSTRAINT reminders_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY reminders
    ADD CONSTRAINT reminders_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY request_usage_daily
    ADD CONSTRAINT request_usage_daily_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY request_usage_daily
    ADD CONSTRAINT request_usage_daily_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY resume_command_templates
    ADD CONSTRAINT resume_command_templates_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY saved_views
    ADD CONSTRAINT saved_views_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY saved_views
    ADD CONSTRAINT saved_views_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_assignees
    ADD CONSTRAINT task_assignees_assigned_by_id_fkey FOREIGN KEY (assigned_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY task_assignees
    ADD CONSTRAINT task_assignees_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_assignees
    ADD CONSTRAINT task_assignees_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_assignees
    ADD CONSTRAINT task_assignees_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_completions
    ADD CONSTRAINT task_completions_completed_by_id_fkey FOREIGN KEY (completed_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY task_completions
    ADD CONSTRAINT task_completions_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_completions
    ADD CONSTRAINT task_completions_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_completions
    ADD CONSTRAINT task_completions_recurrence_id_fkey FOREIGN KEY (recurrence_id) REFERENCES task_recurrences(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY task_labels
    ADD CONSTRAINT task_labels_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_labels
    ADD CONSTRAINT task_labels_org_id_label_id_fkey FOREIGN KEY (org_id, label_id) REFERENCES labels(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_labels
    ADD CONSTRAINT task_labels_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_recurrences
    ADD CONSTRAINT task_recurrences_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_recurrences
    ADD CONSTRAINT task_recurrences_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_statuses
    ADD CONSTRAINT task_statuses_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_statuses
    ADD CONSTRAINT task_statuses_org_id_workflow_id_fkey FOREIGN KEY (org_id, workflow_id) REFERENCES task_workflows(org_id, id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_approver_id_fkey FOREIGN KEY (approver_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_completion_id_fkey FOREIGN KEY (completion_id) REFERENCES task_completions(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_org_id_task_id_fkey FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_requested_by_id_fkey FOREIGN KEY (requested_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY task_waits
    ADD CONSTRAINT task_waits_resolved_by_id_fkey FOREIGN KEY (resolved_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY task_workflows
    ADD CONSTRAINT task_workflows_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_created_by_id_fkey FOREIGN KEY (created_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_deleted_by_id_fkey FOREIGN KEY (deleted_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_done_by_id_fkey FOREIGN KEY (done_by_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_org_id_project_id_fkey FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY tasks
    ADD CONSTRAINT tasks_org_id_status_id_fkey FOREIGN KEY (org_id, status_id) REFERENCES task_statuses(org_id, id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY two_factor_challenges
    ADD CONSTRAINT two_factor_challenges_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY two_factor_recovery_codes
    ADD CONSTRAINT two_factor_recovery_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY users
    ADD CONSTRAINT users_last_org_id_fkey FOREIGN KEY (last_org_id) REFERENCES organizations(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY users
    ADD CONSTRAINT users_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY users
    ADD CONSTRAINT users_photo_id_fkey FOREIGN KEY (photo_id) REFERENCES profile_photos(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY webauthn_challenges
    ADD CONSTRAINT webauthn_challenges_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE access_records ENABLE ROW LEVEL SECURITY;

CREATE POLICY access_records_insert ON access_records FOR INSERT WITH CHECK (((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id))));

ALTER TABLE activities ENABLE ROW LEVEL SECURITY;

ALTER TABLE agent_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE attachment_attempts ENABLE ROW LEVEL SECURITY;

ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_report_attachments ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_report_deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_report_destinations ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_report_messages ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_report_reply_submissions ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_report_submissions ENABLE ROW LEVEL SECURITY;

ALTER TABLE bug_reports ENABLE ROW LEVEL SECURITY;

ALTER TABLE comment_reactions ENABLE ROW LEVEL SECURITY;

ALTER TABLE comments ENABLE ROW LEVEL SECURITY;

ALTER TABLE deletion_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE entity_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE entity_subscriptions ENABLE ROW LEVEL SECURITY;

ALTER TABLE exports ENABLE ROW LEVEL SECURITY;

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE import_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE labels ENABLE ROW LEVEL SECURITY;

ALTER TABLE mcp_oauth_access_tokens ENABLE ROW LEVEL SECURITY;

ALTER TABLE mcp_oauth_authorization_codes ENABLE ROW LEVEL SECURITY;

ALTER TABLE mcp_oauth_client_approvals ENABLE ROW LEVEL SECURITY;

ALTER TABLE mcp_oauth_pending_authorizations ENABLE ROW LEVEL SECURITY;

ALTER TABLE mcp_oauth_refresh_tokens ENABLE ROW LEVEL SECURITY;

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

ALTER TABLE operator_audit ENABLE ROW LEVEL SECURITY;

ALTER TABLE org_billing ENABLE ROW LEVEL SECURITY;

ALTER TABLE org_community_grants ENABLE ROW LEVEL SECURITY;

CREATE POLICY org_isolation ON activities USING (((( SELECT app_org_id() AS app_org_id) IS NOT NULL) AND ((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id))))) WITH CHECK (((( SELECT app_org_id() AS app_org_id) IS NOT NULL) AND ((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id)))));

CREATE POLICY org_isolation ON agent_sessions USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON api_keys USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON attachment_attempts USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON attachments USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON bug_report_attachments USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON bug_report_messages USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON bug_report_reply_submissions USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON bug_report_submissions USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON bug_reports USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON comment_reactions USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON comments USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON deletion_requests USING ((((org_id IS NOT NULL) AND (org_id = ( SELECT app_org_id() AS app_org_id))) OR ((org_id IS NULL) AND (user_id = ( SELECT app_user_id() AS app_user_id))))) WITH CHECK ((((org_id IS NOT NULL) AND (org_id = ( SELECT app_org_id() AS app_org_id))) OR ((org_id IS NULL) AND (user_id = ( SELECT app_user_id() AS app_user_id)))));

CREATE POLICY org_isolation ON entity_links USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON entity_subscriptions USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON exports USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON idempotency_keys USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON import_items USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON imports USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON jobs USING (((( SELECT app_org_id() AS app_org_id) IS NOT NULL) AND ((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id))))) WITH CHECK (((( SELECT app_org_id() AS app_org_id) IS NOT NULL) AND ((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id)))));

CREATE POLICY org_isolation ON labels USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON mcp_oauth_access_tokens USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON mcp_oauth_authorization_codes USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON mcp_oauth_client_approvals USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON mcp_oauth_pending_authorizations USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON mcp_oauth_refresh_tokens USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON notifications USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON org_billing USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON org_community_grants USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON organization_invites USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON organization_slugs FOR SELECT USING (((org_id = ( SELECT app_org_id() AS app_org_id)) OR (org_id IN ( SELECT m.org_id
   FROM organization_members m
  WHERE (m.user_id = ( SELECT app_user_id() AS app_user_id))))));

CREATE POLICY org_isolation ON personal_export_requests USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON profile_photos USING (((( SELECT app_org_id() AS app_org_id) IS NOT NULL) AND ((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id))))) WITH CHECK (((( SELECT app_org_id() AS app_org_id) IS NOT NULL) AND ((org_id IS NULL) OR (org_id = ( SELECT app_org_id() AS app_org_id)))));

CREATE POLICY org_isolation ON project_access_paths USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON project_members USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON projects USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON reminders USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON request_usage_daily USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON request_windows USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON saved_views USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_assignees USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_completions USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_labels USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_recurrences USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_statuses USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_waits USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON task_workflows USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_isolation ON tasks USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_members_delete ON organization_members FOR DELETE USING ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_members_insert ON organization_members FOR INSERT WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_members_read ON organization_members FOR SELECT USING (((org_id = ( SELECT app_org_id() AS app_org_id)) OR (user_id = ( SELECT app_user_id() AS app_user_id))));

CREATE POLICY org_members_update ON organization_members FOR UPDATE USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_slugs_delete ON organization_slugs FOR DELETE USING ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_slugs_insert ON organization_slugs FOR INSERT WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY org_slugs_update ON organization_slugs FOR UPDATE USING ((org_id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((org_id = ( SELECT app_org_id() AS app_org_id)));

ALTER TABLE organization_invites ENABLE ROW LEVEL SECURITY;

ALTER TABLE organization_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE organization_slugs ENABLE ROW LEVEL SECURITY;

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;

CREATE POLICY organizations_delete ON organizations FOR DELETE USING ((id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY organizations_insert ON organizations FOR INSERT WITH CHECK ((id = ( SELECT app_org_id() AS app_org_id)));

CREATE POLICY organizations_read ON organizations FOR SELECT USING (((id = ( SELECT app_org_id() AS app_org_id)) OR (id IN ( SELECT m.org_id
   FROM organization_members m
  WHERE (m.user_id = ( SELECT app_user_id() AS app_user_id))))));

CREATE POLICY organizations_update ON organizations FOR UPDATE USING ((id = ( SELECT app_org_id() AS app_org_id))) WITH CHECK ((id = ( SELECT app_org_id() AS app_org_id)));

ALTER TABLE personal_export_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE profile_photos ENABLE ROW LEVEL SECURITY;

ALTER TABLE project_access_paths ENABLE ROW LEVEL SECURITY;

ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;

ALTER TABLE reminders ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_usage_daily ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_windows ENABLE ROW LEVEL SECURITY;

ALTER TABLE saved_views ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_assignees ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_completions ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_labels ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_recurrences ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_statuses ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_waits ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_workflows ENABLE ROW LEVEL SECURITY;

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;

END
$squash$;
