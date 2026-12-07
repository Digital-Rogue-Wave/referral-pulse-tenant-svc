-- v5.3 T5 (Product Spec R-ACT-10, DB Model §3): plans are trial · grow · scale · enterprise, capped by the trailing-12-month
-- referral ARR (the cap follows from the plan name in code), and nothing is counted any more.
--
-- 1. Plan names: free → trial, starter and growth → grow, scale → scale, enterprise → enterprise, lower-case on
--    tenants.plan, billings.plan, billings.pending_downgrade_plan and the public catalogue (plans.name). A tenant's own
--    manual-invoicing plan keeps its name.
-- 2. The catalogue's Free and Starter rows are retired (soft-deleted, inactive); Growth becomes grow.
-- 3. The count machinery goes: plans.limits, usage_counters, tenant_usages.

-- The v5.2 check allows only the old names, so it goes before the rename.
ALTER TABLE "tenants" DROP CONSTRAINT "tenants_plan_check";
UPDATE "tenants" SET "plan" = CASE lower("plan")
    WHEN 'free' THEN 'trial' WHEN 'starter' THEN 'grow' WHEN 'growth' THEN 'grow' ELSE lower("plan") END;
ALTER TABLE "tenants" ALTER COLUMN "plan" SET DEFAULT 'trial';
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_plan_check" CHECK ("plan" IN ('trial', 'grow', 'scale', 'enterprise'));

UPDATE "billings" SET "plan" = CASE lower("plan")
    WHEN 'free' THEN 'trial' WHEN 'starter' THEN 'grow' WHEN 'growth' THEN 'grow' ELSE lower("plan") END;
UPDATE "billings" SET "pending_downgrade_plan" = CASE lower("pending_downgrade_plan")
    WHEN 'free' THEN 'trial' WHEN 'starter' THEN 'grow' WHEN 'growth' THEN 'grow' ELSE lower("pending_downgrade_plan") END
    WHERE "pending_downgrade_plan" IS NOT NULL;
ALTER TABLE "billings" ALTER COLUMN "plan" SET DEFAULT 'trial';

UPDATE "plans" SET "is_active" = false, "deleted_at" = now()
    WHERE "tenant_id" IS NULL AND "deleted_at" IS NULL AND lower("name") IN ('free', 'starter');
UPDATE "plans" SET "name" = CASE lower("name") WHEN 'growth' THEN 'grow' ELSE lower("name") END
    WHERE "tenant_id" IS NULL AND "deleted_at" IS NULL AND lower("name") IN ('growth', 'scale', 'enterprise');
ALTER TABLE "plans" DROP COLUMN "limits";

DROP TABLE "usage_counters";
DROP TABLE "tenant_usages";
