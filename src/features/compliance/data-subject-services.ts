import type { ServicesConfig } from '@config/services.config';
import type { ReceiptStore } from '@domains/compliance';

export type DataSubjectServiceName = 'tenant' | 'referral' | 'reward' | 'segmentation' | 'analytics' | 'notification' | 'ai' | 'ingestion';

export interface DataSubjectService {
    /** `data_subject_request_receipts.service`, as API §3.15 names it. */
    name: DataSubjectServiceName;
    /** Where to reach it, or `null` for this service's own share (the consent registry), which runs in-process. */
    configKey: Exclude<keyof ServicesConfig, 'auth'> | null;
    /** One receipt is expected per store. */
    stores: readonly ReceiptStore[];
}

/**
 * The services that must answer a data-subject request (v5.7 DB Model `data_subject_request_receipts`), plus this one:
 * the consent registry is keyed on the person's address. The Model's `platform` receipts (dead-letter archive, backups)
 * are not expected yet: neither the archive nor per-subject keys to shred exist, and a receipt would prove an erasure
 * that did not happen (TODO.md).
 */
export const DATA_SUBJECT_SERVICES: readonly DataSubjectService[] = [
    { name: 'tenant', configKey: null, stores: ['postgres'] },
    { name: 'referral', configKey: 'referrals', stores: ['postgres'] },
    { name: 'reward', configKey: 'rewards', stores: ['postgres'] },
    { name: 'segmentation', configKey: 'segmentation', stores: ['postgres'] },
    { name: 'analytics', configKey: 'analytics', stores: ['postgres', 'clickhouse'] },
    { name: 'notification', configKey: 'notifications', stores: ['postgres'] },
    { name: 'ai', configKey: 'contentAi', stores: ['postgres'] },
    { name: 'ingestion', configKey: 'ingestion', stores: ['postgres'] }
];

export const EXPECTED_RECEIPTS = DATA_SUBJECT_SERVICES.flatMap(({ name, stores }) => stores.map((store) => ({ service: name, store })));

export function dataSubjectService(name: string): DataSubjectService {
    const service = DATA_SUBJECT_SERVICES.find((candidate) => candidate.name === name);
    if (!service) {
        throw new Error(`Unknown data-subject service: ${name}`);
    }
    return service;
}

/** The internal route every remote service hosts; Referral Workflow also resolves a subject under it. */
export const DATA_SUBJECT_PATH = '/api/v1/internal/data-subject-requests';
