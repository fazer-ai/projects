import "dotenv/config";
import { defineConfig } from "prisma/config";

// NOTE: fazer-ai/projects#648. Migrations run as the owner role (`MIGRATION_DATABASE_URL`), which
// the app's own role (`DATABASE_URL`, row-level security bound, DML only) cannot replace; unset, it
// is DATABASE_URL, the one-role setup.
const databaseUrl = (
  process.env["MIGRATION_DATABASE_URL"] || process.env["DATABASE_URL"]
)?.replace(
  "${POSTGRES_PORT}",
  process.env["POSTGRES_PORT"] ?? "5432"
);

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: databaseUrl,
  },
});
