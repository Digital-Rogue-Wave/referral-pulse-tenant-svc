-- v5.3 DB Model §3 tenants (T4): the trial and plan state, closure, signup source and the settings v5.3 adds.
--
-- 1. trial_ends_at NOT NULL: every creation path already sets it (signup + 14 days); older rows get the same rule.
-- 2. card_on_file_at: set by the Stripe Billing webhook from now on; a tenant already paying through a live paid
--    subscription has a card, so it is backfilled for those.
-- 3. plan_state ok · trial_locked · cap_reached (default ok); referral_arr_12m (minor units) and its computed_at.
-- 4. signup_source self_service · platform (default self_service).
-- 5. status adds `closing` (account closure, R-ACT-12). `locked` stays allowed: the tenant lock routes are kept
--    (not mentioned by v5.3, which only lists active · suspended · closing · closed).
-- 6. closing_at, export_window_ends_at: the 30-day read-and-export window of a closing account.
-- 7. billing_country nullable: not asked at signup, set from the Stripe customer address or Settings → Billing.
-- 8. legal_name, website_url, brand {logo_url, primary_color, font}, payout_schedule daily · weekly · manual
--    (default daily), archived_at.
-- 9. idx_tenants_trial: the trial-expiry sweep reads the tenants with no card by trial end.
-- `plan` keeps its current values here; the v5.3 plan names (trial · grow · scale · enterprise) come with the plan
-- catalogue change (T5), which rewrites the billing plans the column is kept in step with.

UPDATE "tenants" SET "trial_ends_at" = COALESCE("trial_started_at", "created_at") + INTERVAL '14 days' WHERE "trial_ends_at" IS NULL;
ALTER TABLE "tenants" ALTER COLUMN "trial_ends_at" SET NOT NULL;

ALTER TABLE "tenants"
    ADD COLUMN "card_on_file_at" TIMESTAMPTZ,
    ADD COLUMN "plan_state" VARCHAR(20) NOT NULL DEFAULT 'ok',
    ADD COLUMN "referral_arr_12m" BIGINT,
    ADD COLUMN "referral_arr_computed_at" TIMESTAMPTZ,
    ADD COLUMN "signup_source" VARCHAR(20) NOT NULL DEFAULT 'self_service',
    ADD COLUMN "closing_at" TIMESTAMPTZ,
    ADD COLUMN "export_window_ends_at" TIMESTAMPTZ,
    ADD COLUMN "legal_name" TEXT,
    ADD COLUMN "website_url" TEXT,
    ADD COLUMN "brand" JSONB,
    ADD COLUMN "payout_schedule" VARCHAR(20) NOT NULL DEFAULT 'daily',
    ADD COLUMN "archived_at" TIMESTAMPTZ;

UPDATE "tenants" t SET "card_on_file_at" = now()
    FROM "billings" b
    WHERE b."tenant_id" = t."id" AND b."status" IN ('active', 'past_due', 'unpaid') AND b."plan" <> 'Free';

ALTER TABLE "tenants"
    ADD CONSTRAINT "tenants_plan_state_check" CHECK ("plan_state" IN ('ok', 'trial_locked', 'cap_reached')),
    ADD CONSTRAINT "tenants_signup_source_check" CHECK ("signup_source" IN ('self_service', 'platform')),
    ADD CONSTRAINT "tenants_payout_schedule_check" CHECK ("payout_schedule" IN ('daily', 'weekly', 'manual'));

ALTER TABLE "tenants" DROP CONSTRAINT "tenants_status_check";
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_status_check" CHECK ("status" IN ('active', 'suspended', 'locked', 'closing', 'closed'));

ALTER TABLE "tenants" ALTER COLUMN "billing_country" DROP NOT NULL;

CREATE INDEX "idx_tenants_trial" ON "tenants" ("trial_ends_at") WHERE "card_on_file_at" IS NULL;
