-- US1.7.4 against v5.2: only EU regions are valid tenant data regions (API §8.3 "EU-only: eu-central-1 primary,
-- eu-west-1 failover"; Product Spec R-CTX-01). Every existing row has the eu-central-1 default.

ALTER TABLE "tenants" ADD CONSTRAINT "tenants_data_region_check" CHECK ("data_region" IN ('eu-central-1', 'eu-west-1'));
