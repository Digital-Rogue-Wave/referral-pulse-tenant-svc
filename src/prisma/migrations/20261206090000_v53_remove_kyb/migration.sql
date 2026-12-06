-- v5.3 (#111): there is no company verification (KYB). The verification table and the tenant's status column go.
DROP TABLE "tenant_verifications";

ALTER TABLE "tenants" DROP CONSTRAINT "tenants_verification_status_check";
ALTER TABLE "tenants" DROP COLUMN "verification_status";
