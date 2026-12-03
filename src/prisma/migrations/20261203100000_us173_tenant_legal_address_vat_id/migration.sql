-- US1.7.3 against v5.2 (DB Model §3 tenants; API §3.17 PATCH /v1/tenant/settings updates the legal address and VAT id).
-- Both nullable: a tenant may run without them until it invoices.

ALTER TABLE "tenants" ADD COLUMN "legal_address" JSONB;
ALTER TABLE "tenants" ADD COLUMN "vat_id" TEXT;
