import assert from 'assert';

import { Then, When } from '@cucumber/cucumber';
import { ulid } from 'ulid';

import { ConsentConsumer } from '../../../../src/features/compliance/consent.consumer';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { theOwner } from '../us1.4.1/create-api-keys.steps';

let participantId: string;

const report = async (noticeVersion: string, evidenceEventId = ulid()): Promise<void> => {
    const { tenantId } = theOwner();
    const payload = {
        tenant_id: tenantId,
        subject_key_type: 'participant_id',
        subject_key: participantId,
        purpose: 'program_terms',
        state: 'granted',
        source: 'widget',
        notice_version: noticeVersion,
        recorded_at: new Date().toISOString(),
        evidence_event_id: evidenceEventId
    };
    const envelope = { messageId: ulid(), eventType: 'consent.recorded', tenantId, payload };
    await getTestApp()
        .get(ConsentConsumer)
        .handle({ MessageId: ulid(), Body: JSON.stringify(envelope) } as never);
};

When('Event Ingestion reports that a participant acknowledged {string}, twice for the same signal', async function (version: string) {
    participantId = ulid();
    const signal = ulid();
    await report(version, signal);
    await report(version, signal);
});

When('Event Ingestion reports that the participant acknowledged {string}', async function (version: string) {
    await report(version);
});

Then('the consent registry holds their acknowledgements of {string}, from the widget', async function (versions: string) {
    const rows = await fixturesPrisma.consentRecord.findMany({
        where: { tenantId: theOwner().tenantId, subjectKey: participantId },
        orderBy: { recordedAt: 'asc' }
    });
    assert.deepStrictEqual(
        rows.map((row) => [row.purpose, row.state, row.source, row.noticeVersion]),
        versions.split(', ').map((version) => ['program_terms', 'granted', 'widget', version])
    );
});
