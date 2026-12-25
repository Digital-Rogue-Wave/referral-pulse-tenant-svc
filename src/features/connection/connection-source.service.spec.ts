import { ConfigService } from '@nestjs/config';

import type { ConnectionSources } from '@domains/connection';

import { ConnectionSourceService } from './connection-source.service';
import { ProviderSecretCipher } from './provider-secret.cipher';

const TENANT_ID = '01HQZX000000000000000TEN';
const CONNECTION_ID = '01HQZX000000000000000CON';
const cipher = new ProviderSecretCipher({ get: () => 'a'.repeat(64) } as unknown as ConfigService<never>);
const LINK = 'https://acme.typeform.com/to/F1#refrev_ref=';

const harness = (overrides: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> & { sources: ConnectionSources } = {
        id: CONNECTION_ID,
        tenantId: TENANT_ID,
        provider: 'typeform',
        direction: 'inbound',
        status: 'active',
        config: { nangoConnectionId: 'n-1' },
        sources: {},
        ...overrides
    };
    const delegate = {
        findFirst: jest.fn().mockImplementation(() => Promise.resolve({ ...row })),
        updateMany: jest.fn().mockImplementation(({ data }) => Promise.resolve(Object.assign(row, data)))
    };
    const tx = { $queryRaw: jest.fn(), providerConnection: delegate };
    const emitted: { name: string; event: { payload: Record<string, unknown> } }[] = [];
    const webhooks = {
        read: jest.fn().mockResolvedValue({ surveyLink: LINK, doubleOptIn: null }),
        create: jest.fn().mockResolvedValue({ webhookId: 'w1', signingSecret: 'form-secret' })
    };
    const redis = { setNx: jest.fn().mockResolvedValue(true), del: jest.fn().mockResolvedValue(true) };
    const refOf = (provider: string, config: { nangoConnectionId?: string }) =>
        config.nangoConnectionId ? { connectionId: config.nangoConnectionId, providerConfigKey: provider } : null;
    const service = new ConnectionSourceService(
        { $transaction: (work: (tx: unknown) => unknown) => work(tx) } as never,
        { providerConnection: delegate } as never,
        { runWithContext: (_: unknown, work: () => unknown) => work() } as never,
        { emitAfterCommit: (name: string, event: never) => emitted.push({ name, event }) } as never,
        cipher,
        { refOf } as never,
        webhooks as never,
        redis as never,
        { get: () => 'https://in.example/' } as never,
        { setContext: jest.fn(), log: jest.fn() } as never
    );
    return { service, row, webhooks, redis, emitted };
};

const prepare = (service: ConnectionSourceService, sourceId = 'F1', tenantId = TENANT_ID) =>
    service.prepare(CONNECTION_ID, sourceId, tenantId, 'campaign-service');

describe('The form or list a campaign names (v5.7 API §3.16)', () => {
    describe('given an authorised Typeform connection', () => {
        it('then the webhook is created once, its secret sealed, and Event Ingestion told to drop its cached secrets', async () => {
            const { service, row, webhooks, emitted, redis } = harness();

            const expected = {
                connectionId: CONNECTION_ID,
                sourceId: 'F1',
                available: true,
                surveyLink: LINK,
                doubleOptIn: null,
                firstReceivedAt: null
            };
            await expect(prepare(service)).resolves.toEqual(expected);
            await expect(prepare(service)).resolves.toEqual(expected);

            expect(webhooks.create).toHaveBeenCalledTimes(1);
            expect(webhooks.create.mock.calls[0][1]).toMatchObject({ inboundUrl: `https://in.example/inbound/typeform/${CONNECTION_ID}` });
            expect(row.sources['F1']!.webhookId).toBe('w1');
            expect(cipher.decrypt(row.sources['F1']!.signingSecretEncrypted!)).toBe('form-secret');
            expect(emitted).toHaveLength(1);
            expect(emitted[0]).toMatchObject({ name: 'connection.rotated', event: { payload: { rotatedBy: 'service:campaign-service' } } });
            expect(JSON.stringify(emitted)).not.toContain('form-secret');
            expect(redis.del).toHaveBeenCalledTimes(1);
        });

        it('then a form the provider does not have, or an id that is not one, is not available and gets no webhook', async () => {
            const { service, webhooks } = harness();
            webhooks.read.mockResolvedValue(null);

            await expect(prepare(service)).resolves.toMatchObject({ available: false, surveyLink: null });
            webhooks.read.mockClear();
            await expect(prepare(service, '../me')).resolves.toMatchObject({ available: false });
            expect(webhooks.read).not.toHaveBeenCalled();
            expect(webhooks.create).not.toHaveBeenCalled();
        });

        it('then a second creation at the same time is told to try again', async () => {
            const { service, redis, webhooks } = harness();
            redis.setNx.mockResolvedValue(false);

            await expect(prepare(service)).rejects.toMatchObject({ status: 409 });
            expect(webhooks.create).not.toHaveBeenCalled();
            expect(redis.del).not.toHaveBeenCalled();
        });

        it('then a refused creation keeps nothing and frees the next attempt', async () => {
            const { service, row, webhooks, redis } = harness();
            webhooks.create.mockRejectedValueOnce(new Error('refused'));

            await expect(prepare(service)).rejects.toThrow('refused');
            expect(row.sources).toEqual({});
            expect(redis.del).toHaveBeenCalled();
        });
    });

    it('then a connection of another tenant, or of a billing provider, is unknown', async () => {
        await expect(prepare(harness().service, 'F1', '01HQZX00000000000000OTHER')).resolves.toBeNull();
        await expect(prepare(harness({ provider: 'stripe' }).service)).resolves.toBeNull();
    });

    it('then a connection not authorised yet is a 409, and Tally needs no authorisation', async () => {
        await expect(prepare(harness({ config: {} }).service)).rejects.toMatchObject({ status: 409 });

        const tally = harness({ provider: 'tally', config: {} });
        await expect(prepare(tally.service)).resolves.toMatchObject({ available: true });
        expect(tally.webhooks.create).not.toHaveBeenCalled();
    });

    it('keeps the time of the first response only, beside the webhook', async () => {
        const { service, row } = harness();
        await prepare(service);

        await service.markReceived(CONNECTION_ID, 'F1');
        const first = row.sources['F1'];
        await service.markReceived(CONNECTION_ID, 'F1');

        expect(first).toMatchObject({ webhookId: 'w1', firstReceivedAt: expect.any(String) });
        expect(row.sources['F1']).toEqual(first);
        await expect(prepare(service)).resolves.toMatchObject({ firstReceivedAt: first!.firstReceivedAt });
    });
});
