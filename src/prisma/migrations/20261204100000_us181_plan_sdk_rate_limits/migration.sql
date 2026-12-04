-- v5.2 API §8.1: SDK endpoints are rate-limited per plan — Starter 2,000 · Growth 10,000 · Scale 50,000 req/min.
-- Enterprise is not named; it gets at least Scale's allowance. Free is not named and keeps 20. Catalog plans only
-- (tenant_id IS NULL); a tenant's own manual-invoicing plan keeps whatever was agreed.
UPDATE "plans" SET "limits" = jsonb_set("limits", '{sdk_requests_per_minute}', to_jsonb(v.per_minute))
FROM (VALUES ('Starter', 2000), ('Growth', 10000), ('Scale', 50000), ('Enterprise', 50000)) AS v(name, per_minute)
WHERE "plans"."name" = v.name AND "plans"."tenant_id" IS NULL;
