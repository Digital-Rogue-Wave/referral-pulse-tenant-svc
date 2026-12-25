import { Injectable } from '@nestjs/common';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { DataSubjectRequestType, type SubjectKeys } from '@domains/compliance';

import type { DataSubjectAnswer, DataSubjectQuestion } from './data-subject.client';

/** This service's own share of a data-subject request: the consent registry, the only store here keyed on the person. */
@Injectable()
export class ConsentRegistryShare {
    constructor(private readonly prisma: PrivilegedDatabaseService) {}

    async answer(question: DataSubjectQuestion): Promise<DataSubjectAnswer> {
        const where = { tenantId: question.tenantId, OR: matchers(question.subjectKeys) };
        const recordsOf = { tenantId: question.tenantId, OR: recordMatchers(question.subjectKeys) };
        if (question.type === (DataSubjectRequestType.ERASURE as string)) {
            return this.prisma.$transaction(async (tx) => {
                const consents = await tx.consent.deleteMany({ where });
                const records = await tx.consentRecord.deleteMany({ where: recordsOf });
                return receipt(consents.count + records.count, 'delete');
            });
        }
        const consents = await this.prisma.consent.findMany({
            where,
            select: { trackingConsent: true, marketingConsent: true, consentSource: true, recordedAt: true, withdrawnAt: true },
            orderBy: { recordedAt: 'asc' }
        });
        const consentRecords = await this.prisma.consentRecord.findMany({
            where: recordsOf,
            select: { purpose: true, state: true, source: true, noticeVersion: true, recordedAt: true },
            orderBy: { recordedAt: 'asc' }
        });
        const found = consents.length + consentRecords.length;
        return { ...receipt(found, null), data: found > 0 ? { consents, consentRecords } : null };
    }
}

const receipt = (count: number, technique: 'delete' | null): DataSubjectAnswer => ({
    receipts: [
        { store: 'postgres', status: count > 0 ? 'completed' : 'no_data_found', technique: count > 0 ? technique : null, records_affected: count }
    ],
    retained: []
});

/** `subject_id` holds a participant or an invitee id. An empty list matches nothing. */
const matchers = (keys: SubjectKeys) => [
    { subjectEmailHash: { in: keys.email_hashes ?? [] } },
    { subjectExternalId: { in: keys.external_ids ?? [] } },
    { subjectId: { in: [...(keys.participant_ids ?? []), ...(keys.invitee_ids ?? [])] } }
];

const recordMatchers = (keys: SubjectKeys) => [
    { subjectKeyType: 'email_hash', subjectKey: { in: keys.email_hashes ?? [] } },
    { subjectKeyType: 'external_id', subjectKey: { in: keys.external_ids ?? [] } },
    { subjectKeyType: 'participant_id', subjectKey: { in: keys.participant_ids ?? [] } },
    { subjectKeyType: 'invitee_id', subjectKey: { in: keys.invitee_ids ?? [] } }
];
