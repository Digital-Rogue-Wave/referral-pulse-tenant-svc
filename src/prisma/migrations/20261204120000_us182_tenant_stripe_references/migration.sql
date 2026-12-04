-- v5.2 DB Model §3: tenants carries the platform billing references (stripe_customer_id, stripe_subscription_id; Stripe
-- Billing is the store of record, Product Spec R-INT-02). They are written with the billing row from now on; this fills
-- them, and realigns tenants.plan, from each tenant's billing row (a trial reset or a tenant deletion left it behind).
ALTER TABLE "tenants" ADD COLUMN "stripe_customer_id" TEXT, ADD COLUMN "stripe_subscription_id" TEXT;

UPDATE "tenants" AS t
SET "stripe_customer_id" = b."stripe_customer_id",
    "stripe_subscription_id" = b."stripe_subscription_id",
    "plan" = lower(b."plan")
FROM "billings" AS b
WHERE b."tenant_id" = t."id";
