import type { DatabaseService } from '@app/database/database.service';

import { ConsentRecordService, type ConsentRecordSignal } from './consent-record.service';

const signal = (purpose: string): ConsentRecordSignal => ({
    tenant_id: 't1',
    subject_key_type: 'participant_id',
    subject_key: 'p1',
    purpose,
    state: 'granted',
    source: 'widget',
    recorded_at: '2026-12-24T10:00:00.000Z',
    evidence_event_id: 'e1',
    notice_version: 'de-2026-11'
});

describe('The consent registry by purpose (v5.7 DB Model consent_records)', () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = new ConsentRecordService({ consentRecord: { createMany } } as unknown as DatabaseService);

    beforeEach(() => createMany.mockClear());

    it('keeps an acknowledgement with the wording accepted, once per signal', async () => {
        await expect(service.record(signal('program_terms'))).resolves.toBe(true);

        expect(createMany).toHaveBeenCalledWith({
            data: [
                {
                    tenantId: 't1',
                    subjectKeyType: 'participant_id',
                    subjectKey: 'p1',
                    purpose: 'program_terms',
                    state: 'granted',
                    source: 'widget',
                    noticeVersion: 'de-2026-11',
                    evidenceEventId: 'e1',
                    recordedAt: new Date('2026-12-24T10:00:00.000Z')
                }
            ],
            skipDuplicates: true
        });
    });

    it.each(['tracking', 'marketing'])('leaves %s to the registry that reads the tracked event', async (purpose) => {
        await expect(service.record(signal(purpose))).resolves.toBe(false);
        expect(createMany).not.toHaveBeenCalled();
    });
});
