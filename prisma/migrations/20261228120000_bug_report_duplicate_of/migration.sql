-- AlterTable
ALTER TABLE "bug_reports" ADD COLUMN "duplicate_of_id" BIGINT;

-- CreateIndex
CREATE INDEX "bug_reports_duplicate_of_id_idx" ON "bug_reports"("duplicate_of_id");

-- AddForeignKey
ALTER TABLE "bug_reports" ADD CONSTRAINT "bug_reports_duplicate_of_id_fkey" FOREIGN KEY ("duplicate_of_id") REFERENCES "bug_reports"("id") ON DELETE SET NULL ON UPDATE CASCADE;
