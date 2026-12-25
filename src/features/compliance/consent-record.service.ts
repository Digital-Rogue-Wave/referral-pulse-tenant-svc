import { Injectable } from '@nestjs/common';

import { DatabaseService } from '@app/database/database.service';

/** Ingestion's `consent.recorded` (v5.7 Event Model §5.11), as it arrives off the bus. */
export interface ConsentRecordSignal {
    tenant_id: string;
    subject_key_type: string;
    subject_key: string;
    purpose: string;
    state: string;
    source: string;
    recorded_at: string;
    evidence_event_id: string;
    notice_version?: string;
}

/** The other two purposes travel on the tracked event itself, which `ConsentService` reads. */
const KEPT_PURPOSES: ReadonlySet<string> = new Set(['program_terms', 'offer_claim']);

/** The proof of a consent given to one purpose (Product Spec R-CPL-01, R-PRT-02, R-SDK-10). Append-only. */
@Injectable()
export class ConsentRecordService {
    constructor(private readonly prisma: DatabaseService) {}

    /** False when the purpose is kept elsewhere. A redelivered signal is the row it already wrote. */
    async record(signal: ConsentRecordSignal): Promise<boolean> {
        if (!KEPT_PURPOSES.has(signal.purpose)) {
            return false;
        }
        await this.prisma.consentRecord.createMany({
            data: [
                {
                    tenantId: signal.tenant_id,
                    subjectKeyType: signal.subject_key_type,
                    subjectKey: signal.subject_key,
                    purpose: signal.purpose,
                    state: signal.state,
                    source: signal.source,
                    noticeVersion: signal.notice_version ?? null,
                    evidenceEventId: signal.evidence_event_id,
                    recordedAt: new Date(signal.recorded_at)
                }
            ],
            skipDuplicates: true
        });
        return true;
    }
}
