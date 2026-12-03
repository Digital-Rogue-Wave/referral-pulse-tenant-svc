/**
 * The platform's data regions (v5.2 API §8.3: "EU-only: eu-central-1 primary, eu-west-1 failover"; Product Spec
 * R-CTX-01). A tenant's `data_region` is one of them (database CHECK), and tenant-service refuses to start in any other.
 */
export const EU_DATA_REGIONS = ['eu-central-1', 'eu-west-1'] as const;

export type EuDataRegion = (typeof EU_DATA_REGIONS)[number];
