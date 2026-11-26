import { AuditSinkConsumer, toAuditRecord } from './audit-sink.consumer';

/** The audit sink's input (US1.9.1 F1, US1.1.3 AC3): audit.logged records from the other services into audit_log. */
describe('The audit sink', () => {
    const record = {
        audit_id: '01JAXD7T00000000000000000A',
        tenant_id: '01JTENANT0000000000000000T',
        actor: 'user:01JUSER00000000000000000U',
        action: 'program.updated',
        object_type: 'program',
        object_id: '01JPRG0000000000000000000P',
        reason: null,
        before: { annualPayoutCeiling: 300000 },
        after: { annualPayoutCeiling: 250000 },
        ip_hash: 'a'.repeat(64),
        request_id: 'req-1',
        logged_at: '2026-11-26T10:00:00.000Z'
    };
    const harness = () => {
        const createMany = jest.fn().mockResolvedValue({ count: 1 });
        const consumer = new AuditSinkConsumer(
            { auditLog: { createMany } } as never,
            { runWithContext: (_: unknown, work: () => Promise<unknown>) => work() } as never,
            { safeParse: (text: string) => JSON.parse(text) as unknown } as never,
            { setContext: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as never
        );
        const deliver = (eventType: string, payload: unknown) => consumer.handle({ MessageId: 'm-1', Body: JSON.stringify({ eventType, payload }) });
        return { createMany, deliver };
    };

    describe('given a well-formed audit.logged record', () => {
        it('then it is written to audit_log keyed on its audit_id, with its before and after, never twice', async () => {
            const { createMany, deliver } = harness();

            await deliver('audit.logged', record);

            expect(createMany).toHaveBeenCalledWith({
                data: [
                    expect.objectContaining({
                        id: record.audit_id,
                        tenantId: record.tenant_id,
                        actor: record.actor,
                        action: 'program.updated',
                        targetType: 'program',
                        targetId: record.object_id,
                        before: record.before,
                        after: record.after,
                        ipHash: record.ip_hash,
                        requestId: 'req-1',
                        occurredAt: new Date(record.logged_at)
                    })
                ],
                skipDuplicates: true
            });
        });
    });

    describe('given the catch-all audit.event of a service not yet moved to the record', () => {
        it('then it is acknowledged and left out', async () => {
            const { createMany, deliver } = harness();

            await deliver('audit.event', { eventType: 'campaign.created' });

            expect(createMany).not.toHaveBeenCalled();
        });
    });

    describe('given a malformed record', () => {
        it.each([
            ['an actor outside the v5.2 form', { ...record, actor: 'u-1' }],
            ['no audit id', { ...record, audit_id: undefined }],
            ['an ip hash that is not a hash', { ...record, ip_hash: '203.0.113.7' }],
            ['an unparseable time', { ...record, logged_at: 'yesterday' }]
        ])('then %s is refused and nothing is written', async (_label, bad) => {
            const { createMany, deliver } = harness();

            await deliver('audit.logged', bad);

            expect(createMany).not.toHaveBeenCalled();
            expect(toAuditRecord(bad)).toBeNull();
        });
    });

    describe('given the database is down', () => {
        it('then the error propagates, so SQS redelivers the record', async () => {
            const { createMany, deliver } = harness();
            createMany.mockRejectedValue(new Error('db down'));

            await expect(deliver('audit.logged', record)).rejects.toThrow('db down');
        });
    });
});
