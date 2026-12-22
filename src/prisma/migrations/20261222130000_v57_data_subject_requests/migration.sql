-- v5.7 DB Model: `data_subject_requests` and `data_subject_request_receipts`, written in full, never abbreviated.
-- The existing tables are renamed in place, so the requests already on file stay as proof.

ALTER TABLE "dsr_requests" RENAME TO "data_subject_requests";
ALTER TABLE "data_subject_requests" RENAME CONSTRAINT "dsr_requests_pkey" TO "data_subject_requests_pkey";
ALTER TABLE "data_subject_requests" RENAME CONSTRAINT "dsr_requests_tenant_id_fkey" TO "data_subject_requests_tenant_id_fkey";
ALTER TABLE "data_subject_requests" RENAME COLUMN "request_type" TO "type";
ALTER TABLE "data_subject_requests" RENAME COLUMN "due_at" TO "deadline";
ALTER TABLE "data_subject_requests" RENAME COLUMN "requested_by" TO "submitted_by";
ALTER TABLE "data_subject_requests" ADD COLUMN "subject_keys" JSONB;
ALTER TABLE "data_subject_requests" ADD COLUMN "requested_at" TIMESTAMPTZ;
ALTER TABLE "data_subject_requests" ADD COLUMN "client_reference" VARCHAR(255);
ALTER TABLE "data_subject_requests" ADD COLUMN "export_ref" TEXT;

UPDATE "data_subject_requests" SET
    "requested_at" = "created_at",
    "submitted_by" = COALESCE("submitted_by", 'system'),
    "subject_keys" = jsonb_strip_nulls(jsonb_build_object(
        'email_hashes', CASE WHEN "subject_email_hash" IS NOT NULL THEN jsonb_build_array("subject_email_hash") END,
        'external_ids', CASE WHEN "subject_external_id" IS NOT NULL THEN jsonb_build_array("subject_external_id") END,
        'participant_ids', CASE WHEN "subject_id" IS NOT NULL THEN jsonb_build_array("subject_id") END
    ));

ALTER TABLE "data_subject_requests" DROP CONSTRAINT "dsr_requests_status_check";
ALTER TABLE "data_subject_requests" DROP CONSTRAINT "dsr_requests_subject_present_check";
UPDATE "data_subject_requests" SET "status" = 'in_progress' WHERE "status" = 'pending';
ALTER TABLE "data_subject_requests" RENAME CONSTRAINT "dsr_requests_type_check" TO "data_subject_requests_type_check";
ALTER TABLE "data_subject_requests" ADD CONSTRAINT "data_subject_requests_status_check"
    CHECK ("status" IN ('in_progress', 'completed', 'failed'));
ALTER TABLE "data_subject_requests" ALTER COLUMN "status" SET DEFAULT 'in_progress';
ALTER TABLE "data_subject_requests" ALTER COLUMN "subject_keys" SET NOT NULL;
ALTER TABLE "data_subject_requests" ALTER COLUMN "requested_at" SET NOT NULL;
ALTER TABLE "data_subject_requests" ALTER COLUMN "submitted_by" TYPE VARCHAR(64);
ALTER TABLE "data_subject_requests" ALTER COLUMN "submitted_by" SET NOT NULL;
DROP INDEX "idx_dsr_subject_email";
-- Carried by `subject_keys` above.
ALTER TABLE "data_subject_requests" DROP COLUMN "subject_id", DROP COLUMN "subject_email_hash", DROP COLUMN "subject_external_id";

ALTER TABLE "dsr_receipts" RENAME TO "data_subject_request_receipts";
ALTER TABLE "data_subject_request_receipts" RENAME CONSTRAINT "dsr_receipts_pkey" TO "data_subject_request_receipts_pkey";
ALTER TABLE "data_subject_request_receipts" RENAME CONSTRAINT "dsr_receipts_dsr_request_id_fkey" TO "data_subject_request_receipts_request_id_fkey";
ALTER TABLE "data_subject_request_receipts" RENAME COLUMN "dsr_request_id" TO "request_id";
ALTER TABLE "data_subject_request_receipts" RENAME COLUMN "service_name" TO "service";
ALTER TABLE "data_subject_request_receipts" RENAME COLUMN "received_at" TO "completed_at";
ALTER TABLE "data_subject_request_receipts" RENAME COLUMN "receipt" TO "details";
ALTER TABLE "data_subject_request_receipts" ADD COLUMN "store" VARCHAR(20) NOT NULL DEFAULT 'postgres';
ALTER TABLE "data_subject_request_receipts" ALTER COLUMN "store" DROP DEFAULT;
ALTER TABLE "data_subject_request_receipts" ADD COLUMN "technique" VARCHAR(20);
ALTER TABLE "data_subject_request_receipts" ADD COLUMN "records_affected" INTEGER;
ALTER TABLE "data_subject_request_receipts" ADD COLUMN "export_ref" TEXT;

-- A service without a receipt is what `pending` means now; the old placeholder rows were never answered.
ALTER TABLE "data_subject_request_receipts" DROP CONSTRAINT "dsr_receipts_status_check";
UPDATE "data_subject_request_receipts" SET "status" = 'completed' WHERE "status" = 'partial';
UPDATE "data_subject_request_receipts" SET "status" = 'failed' WHERE "status" = 'pending';
ALTER TABLE "data_subject_request_receipts" ADD CONSTRAINT "data_subject_request_receipts_status_check"
    CHECK ("status" IN ('completed', 'no_data_found', 'failed'));
ALTER TABLE "data_subject_request_receipts" ADD CONSTRAINT "data_subject_request_receipts_store_check"
    CHECK ("store" IN ('postgres', 'clickhouse', 'redis', 's3', 'temporal', 'dlq_archive'));
ALTER TABLE "data_subject_request_receipts" ADD CONSTRAINT "data_subject_request_receipts_technique_check"
    CHECK ("technique" IN ('anonymise', 'mutation', 'crypto_shred', 'delete'));
DROP INDEX "dsr_receipts_dsr_request_id_service_name_key";
CREATE UNIQUE INDEX "data_subject_request_receipts_request_id_service_store_key"
    ON "data_subject_request_receipts"("request_id", "service", "store");
