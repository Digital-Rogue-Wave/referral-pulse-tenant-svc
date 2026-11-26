-- US1.1.1 against v5.2 (DB Model §3 tenants, users, audit_log).
--
-- 1. tenants.plan: the plan on the tenant row (free · starter · growth · scale · enterprise), kept in step with the
--    billing row by the Stripe webhook. Backfilled from billings; a tenant without one is on free.
-- 2. tenants.billing_country NOT NULL: it selects the lawful-contact notice wording and the payout tax rules. No default
--    can be guessed, so this refuses to run while a tenant has none: set them first (PATCH /v1/tenant/settings).
-- 3. users.kratos_identity_id nullable: an invited user exists before an Ory identity does (status `invited`).
-- 4. audit_log.actor: one column in the spec's form — user:{id} · service:{name} · super_admin:{id} — for new entries.

ALTER TABLE "tenants" ADD COLUMN "plan" VARCHAR(20) NOT NULL DEFAULT 'free';
UPDATE "tenants" t SET "plan" = lower(b."plan") FROM "billings" b WHERE b."tenant_id" = t."id";
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_plan_check" CHECK ("plan" IN ('free', 'starter', 'growth', 'scale', 'enterprise'));

DO $$
DECLARE
    missing integer;
BEGIN
    SELECT count(*) INTO missing FROM "tenants" WHERE "billing_country" IS NULL;
    IF missing > 0 THEN
        RAISE EXCEPTION '% tenant(s) have no billing_country; set it before this migration (v5.2 DB Model §3: NOT NULL)', missing;
    END IF;
END $$;
ALTER TABLE "tenants" ALTER COLUMN "billing_country" SET NOT NULL;

ALTER TABLE "users" ALTER COLUMN "kratos_identity_id" DROP NOT NULL;
-- An active or disabled member has signed in; only an invited one may lack the identity.
ALTER TABLE "users" ADD CONSTRAINT "users_identity_unless_invited" CHECK ("status" = 'invited' OR "kratos_identity_id" IS NOT NULL);

ALTER TABLE "audit_log" RENAME COLUMN "actor_user_id" TO "actor";
-- The log is append-only (its trigger refuses UPDATE), so earlier entries keep the actor they were written with
-- (a bare user id, `system`, `staff:{id}`); NOT VALID makes the spec form binding for every entry from now on.
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_check" CHECK ("actor" ~ '^(user|service|super_admin):.+') NOT VALID;
