-- v5.5 DB Model §3.
-- connections (API §3.16): Borderless, Runa and Tango join; Wise leaves. A live Wise connection is revoked — nothing can
--   pay through it any more — and its row stays, so past payouts remain attributable.
--   purpose  billing | payout | gift_card | crm | automation, derived from the provider.
-- tenants: privacy_notice_url (US1.7.9), reporting_currency (US1.7.10), trial_locked_at (US1.8.8, start of the 90 days).
-- consents: `unsubscribe_link` joins the sources (Event Model §2.4).

ALTER TABLE "connections" DROP CONSTRAINT "connections_provider_check";
UPDATE "connections" SET "status" = 'revoked', "revoked_at" = COALESCE("revoked_at", now())
WHERE "provider" = 'wise' AND "status" <> 'revoked';
ALTER TABLE "connections" ADD CONSTRAINT "connections_provider_check" CHECK (
    "provider" IN ('stripe', 'paddle', 'chargebee', 'paypal', 'tremendous', 'borderless', 'runa', 'tango', 'hubspot', 'salesforce', 'zapier')
    OR ("provider" IN ('crm', 'wise') AND "status" = 'revoked')
);

ALTER TABLE "connections" ADD COLUMN "purpose" VARCHAR(20);
UPDATE "connections" SET "purpose" = CASE
    WHEN "provider" IN ('stripe', 'paddle', 'chargebee') THEN 'billing'
    WHEN "provider" IN ('runa', 'tango') THEN 'gift_card'
    WHEN "provider" IN ('hubspot', 'salesforce', 'crm') THEN 'crm'
    WHEN "provider" = 'zapier' THEN 'automation'
    ELSE 'payout'
END;
ALTER TABLE "connections" ALTER COLUMN "purpose" SET NOT NULL;
ALTER TABLE "connections" ADD CONSTRAINT "connections_purpose_check"
    CHECK ("purpose" IN ('billing', 'payout', 'gift_card', 'crm', 'automation'));

ALTER TABLE "tenants"
    ADD COLUMN "privacy_notice_url" TEXT,
    ADD COLUMN "reporting_currency" CHAR(3) NOT NULL DEFAULT 'EUR',
    ADD COLUMN "trial_locked_at" TIMESTAMPTZ;
-- A tenant already locked: its 90 days start now, the only date that takes nothing away from it.
UPDATE "tenants" SET "trial_locked_at" = now() WHERE "plan_state" = 'trial_locked';

ALTER TABLE "consents" DROP CONSTRAINT "consents_source_check";
ALTER TABLE "consents" ADD CONSTRAINT "consents_source_check"
    CHECK ("consent_source" IN ('cmp_banner', 'signup_form', 'api', 'widget', 'inherited', 'unsubscribe_link'));
