-- v5.3 DB Model §3 api_keys (Product Spec R-SDK-09, Architecture §8):
-- first_loaded_at, origins: the SDK has called under a publishable key, and from where (from sdk.script_loaded) —
--   the widget status of the Go-live page and Integration Health, never a go-live check.
-- allowed_origins: the CORS allowlist of a publishable key, set in Settings and carried to Event Ingestion.
ALTER TABLE "api_keys"
    ADD COLUMN "first_loaded_at" TIMESTAMPTZ,
    ADD COLUMN "origins" JSONB,
    ADD COLUMN "allowed_origins" JSONB;
