import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma-gen/generated/client';

import { ConnectionProvider, ConnectionStatus, receiverPath } from '@domains/connection';
import type { IAuthenticatedUser } from '@app/types';

import { ConnectionService } from './connection.service';
import { ProviderSecretCipher } from './provider-secret.cipher';

const TENANT_ID = '01HQZX000000000000000TEN';
const CONNECTION_ID = '01HQZX000000000000000CON';
const STRIPE_SECRET = 'whsec_live_abcdefghijklmnop';

const cipher = new ProviderSecretCipher({ get: () => 'a'.repeat(64) } as unknown as ConfigService<never>);

const uniqueViolation = (): Prisma.PrismaClientKnownRequestError =>
    new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '7.4.0' });

const row = (overrides: Record<string, unknown> = {}) => ({
    id: CONNECTION_ID,
    tenantId: TENANT_ID,
    provider: ConnectionProvider.STRIPE,
    purpose: 'billing',
    direction: 'inbound',
    status: ConnectionStatus.PENDING_VERIFICATION,
    name: null,
    credentialsEncrypted: null,
    signingSecretEncrypted: cipher.encrypt(STRIPE_SECRET),
    previousSigningSecretEncrypted: null,
    previousSecretValidUntil: null,
    config: {},
    lastVerifiedAt: null,
    lastSyncAt: null,
    createdBy: 'user-1',
    createdAt: new Date('2026-11-19T10:00:00Z'),
    updatedAt: new Date('2026-11-19T10:00:00Z'),
    sources: {},
    revokedAt: null,
    ...overrides
});

const harness = (options: { inboundPublicBaseUrl?: string; testFailure?: { code: string; message: string }; manages?: boolean } = {}) => {
    const delegate = {
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve(row(data))),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve(row(data))),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn()
    };
    const scopedFindFirst = jest.fn();
    const emitted: { name: string; event: { payload?: Record<string, unknown>; userId?: string } }[] = [];
    const check = jest.fn().mockResolvedValue(options.testFailure ?? null);
    // The rule of which connection is bound is the real one; only the calls to Nango are stubbed.
    const refOf = (provider: string, config: Record<string, unknown>) =>
        config.nangoConnectionId ? { connectionId: config.nangoConnectionId, providerConfigKey: provider } : null;
    const nango = {
        refOf,
        importKey: jest.fn().mockResolvedValue('nango-1'),
        connectLink: jest.fn().mockResolvedValue({ url: 'https://connect.nango.dev/x', expiresAt: new Date('2026-12-12T10:30:00Z') }),
        findAuthorised: jest.fn().mockResolvedValue(null),
        belongsTo: jest.fn().mockResolvedValue(true),
        credentials: jest.fn().mockResolvedValue({ apiKey: 'nango-held-key' }),
        remove: jest.fn().mockResolvedValue(undefined),
        check: jest.fn().mockResolvedValue(options.testFailure ?? null)
    };
    const userHas = jest.fn().mockResolvedValue(options.manages ?? true);
    const redisSet = jest.fn().mockResolvedValue('OK');
    const removeAll = jest.fn().mockResolvedValue(undefined);

    const prisma = { providerConnection: delegate, $transaction: (fn: (tx: unknown) => unknown) => fn({ providerConnection: delegate }) };
    const service = new ConnectionService(
        prisma as never,
        prisma as never,
        { runWithContext: (_: unknown, work: () => Promise<unknown>) => work() } as never,
        {
            getRequiredTenantId: () => TENANT_ID,
            forModel: () => ({ findFirst: scopedFindFirst, findMany: jest.fn().mockResolvedValue([]) })
        } as never,
        { emitAfterCommit: (name: string, event: never) => emitted.push({ name, event }) } as never,
        cipher,
        { check } as never,
        nango as never,
        { userHas } as never,
        { setContext: jest.fn(), log: jest.fn(), warn: jest.fn() } as never,
        { getClient: () => ({ set: redisSet }) } as never,
        { get: () => options.inboundPublicBaseUrl } as never,
        { removeAll } as never
    );
    return { service, delegate, scopedFindFirst, emitted, check, nango, userHas, redisSet, removeAll };
};

const expectBadRequest = async (promise: Promise<unknown>, param: string): Promise<void> => {
    await expect(promise).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST, param });
};

describe('Connections (v5.5 API §3.16)', () => {
    describe('when the Owner creates one', () => {
        it('then a Stripe connection is inbound, pending verification, with its inbound URL and a sealed secret', async () => {
            const { service, delegate, emitted } = harness({ inboundPublicBaseUrl: 'https://api.refrev.io/' });

            const response = await service.create('user-1', { provider: ConnectionProvider.STRIPE, credentials: { signingSecret: STRIPE_SECRET } });

            const data = delegate.create.mock.calls[0][0].data;
            expect(data).toMatchObject({ direction: 'inbound', purpose: 'billing', credentialsEncrypted: null });
            expect(cipher.decrypt(data.signingSecretEncrypted)).toBe(STRIPE_SECRET);
            expect(response).toMatchObject({
                status: 'pending_verification',
                inboundUrl: `https://api.refrev.io${receiverPath('stripe', data.id)}`
            });
            expect(JSON.stringify(response)).not.toContain(STRIPE_SECRET);
            expect(emitted[0]).toMatchObject({
                name: 'connection.created',
                event: { payload: { direction: 'inbound', status: 'pending_verification' } }
            });
        });

        it('then a Zapier connection is outbound, stores nothing and has no inbound URL', async () => {
            const { service, delegate } = harness();

            const response = await service.create('user-1', { provider: ConnectionProvider.ZAPIER });

            expect(delegate.create.mock.calls[0][0].data).toMatchObject({
                direction: 'outbound',
                signingSecretEncrypted: null,
                credentialsEncrypted: null
            });
            expect(JSON.parse(JSON.stringify(response))).not.toHaveProperty('inboundUrl');
        });

        it('then a Chargebee connection keeps its basic-auth pair as the secret its callbacks are checked with', async () => {
            const { service, delegate } = harness();

            await service.create('user-1', {
                provider: ConnectionProvider.CHARGEBEE,
                credentials: { basicAuthUser: 'cb', basicAuthPassword: 'pa55word!' }
            });

            expect(cipher.decrypt(delegate.create.mock.calls[0][0].data.signingSecretEncrypted)).toBe('cb:pa55word!');
        });

        it('then a PayPal connection is both ways: the webhook secret and the outbound credential are sealed apart', async () => {
            const { service, delegate } = harness();

            await service.create('user-1', {
                provider: ConnectionProvider.PAYPAL,
                credentials: { signingSecret: 'paypal-app-secret-0001', apiKey: 'paypal-api-key-0001' }
            });

            const data = delegate.create.mock.calls[0][0].data;
            expect(data.direction).toBe('both');
            expect(JSON.parse(cipher.decrypt(data.credentialsEncrypted))).toEqual({ apiKey: 'paypal-api-key-0001' });
        });

        it.each([
            [
                'a direction other than the matrix',
                { provider: ConnectionProvider.STRIPE, direction: 'outbound', credentials: { signingSecret: STRIPE_SECRET } },
                'direction'
            ],
            ['no signing secret for Stripe', { provider: ConnectionProvider.STRIPE, credentials: {} }, 'credentials.signing_secret'],
            [
                'an api key on an inbound-only provider',
                { provider: ConnectionProvider.PADDLE, credentials: { signingSecret: STRIPE_SECRET, apiKey: 'k-0000000001' } },
                'credentials.api_key'
            ],
            [
                'no outbound credential for Borderless',
                { provider: ConnectionProvider.BORDERLESS, credentials: { signingSecret: STRIPE_SECRET } },
                'credentials.api_key'
            ],
            [
                'a Stripe secret key',
                { provider: ConnectionProvider.STRIPE, credentials: { signingSecret: STRIPE_SECRET, restrictedKey: 'sk_live_0000001' } },
                'credentials.restricted_key'
            ],
            [
                'a Chargebee key without its site',
                {
                    provider: ConnectionProvider.CHARGEBEE,
                    credentials: { basicAuthUser: 'cb', basicAuthPassword: 'pa55word!', restrictedKey: 'live_key_01' }
                },
                'config.site'
            ],
            [
                'a Chargebee site that is another host',
                {
                    provider: ConnectionProvider.CHARGEBEE,
                    credentials: { basicAuthUser: 'cb', basicAuthPassword: 'pa55word!', restrictedKey: 'live_key_01' },
                    config: { site: 'evil.test/x' }
                },
                'config.site'
            ],
            [
                'an oauth code for HubSpot',
                { provider: ConnectionProvider.HUBSPOT, credentials: { oauthCode: 'code-0001' } },
                'credentials.oauth_code'
            ],
            [
                'a Nango connection named by the client',
                { provider: ConnectionProvider.HUBSPOT, config: { nangoConnectionId: 'someone-elses' } },
                'config'
            ],
            ['credentials on Zapier', { provider: ConnectionProvider.ZAPIER, credentials: { apiKey: 'k-0000000001' } }, 'credentials'],
            [
                'half a Chargebee pair',
                { provider: ConnectionProvider.CHARGEBEE, credentials: { basicAuthUser: 'cb' } },
                'credentials.basic_auth_password'
            ]
        ])('then %s is a 400 naming the field', async (_, dto, param) => {
            await expectBadRequest(harness().service.create('user-1', dto as never), param);
        });

        const stripeWithKey = {
            provider: ConnectionProvider.STRIPE,
            credentials: { signingSecret: STRIPE_SECRET, restrictedKey: 'rk_live_0000001' }
        };

        it('then a second live connection for the same provider is a 409 connection_exists, before Nango is called', async () => {
            const { service, scopedFindFirst, nango, delegate } = harness();
            scopedFindFirst.mockResolvedValue(row());

            await expect(service.create('user-1', stripeWithKey)).rejects.toMatchObject({ code: 'connection_exists', status: HttpStatus.CONFLICT });
            expect(nango.importKey).not.toHaveBeenCalled();
            expect(delegate.create).not.toHaveBeenCalled();
        });

        it('then of two created at once the loser is a 409 too, and its key leaves Nango', async () => {
            const { service, delegate, nango } = harness();
            delegate.create.mockRejectedValue(uniqueViolation());

            await expect(service.create('user-1', stripeWithKey)).rejects.toMatchObject({ code: 'connection_exists' });
            expect(nango.remove).toHaveBeenCalledWith({ connectionId: 'nango-1', providerConfigKey: 'stripe' });
        });

        it('then a Stripe connection with a restricted key is both ways, and the key is in Nango, not here (US1.5.13)', async () => {
            const { service, delegate, nango } = harness();

            const response = await service.create('user-1', stripeWithKey);

            const data = delegate.create.mock.calls[0][0].data;
            expect(nango.importKey).toHaveBeenCalledWith('stripe', 'rk_live_0000001', {}, { id: data.id, tenantId: TENANT_ID });
            expect(data).toMatchObject({ direction: 'both', credentialsEncrypted: null, config: { nangoConnectionId: 'nango-1' } });
            expect(JSON.stringify(data)).not.toContain('rk_live_0000001');
            expect(response.config).toEqual({});
        });

        it('then HubSpot answers with the page where the tenant authorises it, and needs no credential', async () => {
            const { service, nango } = harness({ inboundPublicBaseUrl: 'https://api.refrev.io' });

            const response = await service.create('user-1', { provider: ConnectionProvider.HUBSPOT });

            expect(response).toMatchObject({ purpose: 'crm', direction: 'both', connectLink: 'https://connect.nango.dev/x' });
            expect(nango.connectLink).toHaveBeenCalledWith('hubspot', {}, expect.objectContaining({ id: response.id }));
        });
    });

    describe('when someone lists the connections (US1.5.10)', () => {
        const reader: IAuthenticatedUser = { userId: 'u2', tenantId: TENANT_ID, source: 'dashboard' };

        it('then who manages them sees them in full, checked live', async () => {
            const { service, scopedFindFirst, userHas } = harness();
            scopedFindFirst.mockResolvedValue(row());

            await expect(service.findOne(CONNECTION_ID, reader)).resolves.toHaveProperty('config');
            expect(userHas).toHaveBeenCalledWith('u2', TENANT_ID, 'api_keys:manage');
        });

        it('then anyone else gets exactly five fields', async () => {
            const { service, scopedFindFirst } = harness({ manages: false });
            scopedFindFirst.mockResolvedValue(row({ config: { accountId: 'acct_1' } }));

            await expect(service.findOne(CONNECTION_ID, reader)).resolves.toEqual({
                id: CONNECTION_ID,
                provider: 'stripe',
                purpose: 'billing',
                direction: 'inbound',
                status: 'pending_verification'
            });
        });

        it('then a Super Admin sees them in full without a Keto grant in the tenant', async () => {
            const { service, scopedFindFirst, userHas } = harness({ manages: false });
            scopedFindFirst.mockResolvedValue(row());

            await expect(service.findOne(CONNECTION_ID, { ...reader, userId: '', source: 'super_admin' })).resolves.toHaveProperty('config');
            expect(userHas).not.toHaveBeenCalled();
        });
    });

    describe('when the Owner rotates the signing secret', () => {
        it('then the old secret is kept for 24 hours and connection.rotated says until when', async () => {
            const { service, delegate, scopedFindFirst, emitted } = harness();
            const before = row({ status: 'active' });
            scopedFindFirst.mockResolvedValue(before);

            await service.rotate(CONNECTION_ID, 'user-1', { credentials: { signingSecret: 'whsec_new_secret_000001' } });

            const data = delegate.update.mock.calls[0][0].data;
            expect(cipher.decrypt(data.signingSecretEncrypted)).toBe('whsec_new_secret_000001');
            expect(data.previousSigningSecretEncrypted).toBe(before.signingSecretEncrypted);
            const hours = (data.previousSecretValidUntil.getTime() - Date.now()) / 3_600_000;
            expect(hours).toBeGreaterThan(23.9);
            expect(hours).toBeLessThanOrEqual(24);
            expect(emitted[0]).toMatchObject({
                name: 'connection.rotated',
                event: { payload: { oldSecretValidUntil: data.previousSecretValidUntil } }
            });
        });

        it('then an outbound-only rotation replaces the credential with no grace period', async () => {
            const { service, delegate, scopedFindFirst, emitted } = harness();
            scopedFindFirst.mockResolvedValue(row({ provider: 'borderless', direction: 'both' }));

            await service.rotate(CONNECTION_ID, 'user-1', { credentials: { apiKey: 'borderless-key-000000002' } });

            expect(delegate.update.mock.calls[0][0].data).not.toHaveProperty('previousSigningSecretEncrypted');
            expect(emitted[0]!.event.payload).toMatchObject({ oldSecretValidUntil: null });
        });

        it('then adding a restricted key to an inbound Stripe connection turns it both ways (US1.5.13)', async () => {
            const { service, delegate, scopedFindFirst, emitted } = harness();
            scopedFindFirst.mockResolvedValue(row({ status: 'active' }));

            await service.rotate(CONNECTION_ID, 'user-1', { credentials: { restrictedKey: 'rk_live_0000002' } });

            expect(delegate.update.mock.calls[0][0].data).toEqual({
                direction: 'both',
                credentialsEncrypted: null,
                config: { nangoConnectionId: 'nango-1' }
            });
            expect(emitted[0]!.event.payload).toMatchObject({ direction: 'both' });
        });

        it('then the key it replaces leaves Nango only once the new one is stored', async () => {
            const { service, delegate, scopedFindFirst, nango } = harness();
            scopedFindFirst.mockResolvedValue(row({ direction: 'both', config: { nangoConnectionId: 'nango-0' } }));
            delegate.update.mockRejectedValueOnce(new Error('database down'));

            await expect(service.rotate(CONNECTION_ID, 'user-1', { credentials: { restrictedKey: 'rk_live_0000002' } })).rejects.toThrow();
            expect(nango.remove).not.toHaveBeenCalledWith({ connectionId: 'nango-0', providerConfigKey: 'stripe' });

            await service.rotate(CONNECTION_ID, 'user-1', { credentials: { restrictedKey: 'rk_live_0000002' } });
            expect(nango.remove).toHaveBeenCalledWith({ connectionId: 'nango-0', providerConfigKey: 'stripe' });
        });

        it('then HubSpot gets a new link, with nothing to send', async () => {
            const { service, scopedFindFirst } = harness();
            scopedFindFirst.mockResolvedValue(row({ provider: 'hubspot', direction: 'both', signingSecretEncrypted: null }));

            await expect(service.rotate(CONNECTION_ID, 'user-1', { credentials: {} })).resolves.toMatchObject({
                connectLink: 'https://connect.nango.dev/x'
            });
        });

        it('then an empty rotation is a 400 and a revoked connection a 404', async () => {
            const { service, scopedFindFirst } = harness();
            scopedFindFirst.mockResolvedValueOnce(row());
            await expectBadRequest(service.rotate(CONNECTION_ID, 'user-1', { credentials: {} }), 'credentials');

            scopedFindFirst.mockResolvedValueOnce(null);
            await expect(service.rotate(CONNECTION_ID, 'user-1', { credentials: { signingSecret: STRIPE_SECRET } })).rejects.toMatchObject({
                status: HttpStatus.NOT_FOUND
            });
        });
    });

    describe('given webhooks this service created on forms of the connection (v5.7 API §3.16)', () => {
        const source = (secret: string) => ({ webhookId: 'refrev-1', signingSecretEncrypted: cipher.encrypt(secret), firstReceivedAt: null });
        const typeform = () =>
            row({
                provider: 'typeform',
                status: 'active',
                config: { nangoConnectionId: 'nango-1' },
                sources: { a: source('secret-a'), b: source('secret-b') }
            });

        it('then Event Ingestion receives the secret of each', async () => {
            const { service, delegate } = harness();
            delegate.findFirst.mockResolvedValue(typeform());

            await expect(service.findForReceiver(ConnectionProvider.TYPEFORM, CONNECTION_ID)).resolves.toMatchObject({
                sourceSigningSecrets: ['secret-a', 'secret-b']
            });
        });

        it('then revoking deletes them at the provider while Nango still holds the authorisation', async () => {
            const { service, scopedFindFirst, removeAll, nango } = harness();
            scopedFindFirst.mockResolvedValue(typeform());

            await service.revoke(CONNECTION_ID, 'user-1');

            expect(Object.keys(removeAll.mock.calls[0][2])).toEqual(['a', 'b']);
            expect(removeAll.mock.invocationCallOrder[0]).toBeLessThan(nango.remove.mock.invocationCallOrder[0]!);
        });
    });

    describe('when the Owner tests a connection', () => {
        it('then a passing outbound check activates a pending connection once', async () => {
            const { service, scopedFindFirst, check, emitted } = harness();
            scopedFindFirst.mockResolvedValue(
                row({ provider: 'borderless', direction: 'both', credentialsEncrypted: cipher.encrypt('{"apiKey":"borderless-key-1"}') })
            );

            const result = await service.test(CONNECTION_ID, 'user-1');

            expect(check).toHaveBeenCalledWith('borderless', 'borderless-key-1', {});
            expect(result).toEqual({ ok: true, checkedAt: expect.any(Date), error: null });
            expect(emitted[0]).toMatchObject({ name: 'connection.verified', event: { payload: { source: 'test', status: 'active' } } });
        });

        it('then a failing check is an answer that says why, and the status stays', async () => {
            const error = { code: 'invalid_credentials', message: 'The provider refused the credentials' };
            const { service, scopedFindFirst, emitted } = harness({ testFailure: error });
            scopedFindFirst.mockResolvedValue(row({ provider: 'borderless', direction: 'both' }));

            await expect(service.test(CONNECTION_ID, 'user-1')).resolves.toMatchObject({ ok: false, error });
            expect(emitted).toHaveLength(0);
        });

        it('then an inbound Stripe connection answers that no key is stored', async () => {
            const { service, scopedFindFirst } = harness();
            scopedFindFirst.mockResolvedValue(row());

            await expect(service.test(CONNECTION_ID, 'user-1')).resolves.toMatchObject({ ok: false, error: { code: 'invalid_credentials' } });
        });

        it('then a connection the tenant authorised by link is found in Nango, kept and activated', async () => {
            const { service, scopedFindFirst, delegate, nango, emitted } = harness();
            scopedFindFirst.mockResolvedValue(row({ provider: 'tremendous', purpose: 'payout', direction: 'both' }));
            nango.findAuthorised.mockResolvedValue('nango-7');

            await expect(service.test(CONNECTION_ID, 'user-1')).resolves.toMatchObject({ ok: true });

            expect(delegate.updateMany.mock.calls[0][0].data).toEqual({ config: { nangoConnectionId: 'nango-7' } });
            expect(nango.check).toHaveBeenCalledWith('tremendous', { connectionId: 'nango-7', providerConfigKey: 'tremendous' });
            expect(emitted[0]!.name).toBe('connection.verified');
        });

        it('then one whose link was never used says so', async () => {
            const { service, scopedFindFirst, nango } = harness();
            scopedFindFirst.mockResolvedValue(row({ provider: 'hubspot', purpose: 'crm', direction: 'both' }));

            await expect(service.test(CONNECTION_ID, 'user-1')).resolves.toMatchObject({ ok: false, error: { code: 'invalid_credentials' } });
            expect(nango.check).not.toHaveBeenCalled();
        });
    });

    describe('when Event Ingestion reports the first verified callback', () => {
        it('then the connection turns active and connection.verified names the ingestion service', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(row());

            await expect(service.markVerifiedByCallback(CONNECTION_ID, 'ingestion-svc')).resolves.toEqual({
                connectionId: CONNECTION_ID,
                status: 'active'
            });
            expect(emitted[0]).toMatchObject({
                name: 'connection.verified',
                event: { userId: 'service:ingestion-svc', payload: { source: 'callback' } }
            });
        });

        it('then a CRM authorisation is kept with the connection it was made for', async () => {
            const { service, delegate, nango } = harness();
            delegate.findFirst.mockResolvedValue(row({ provider: 'hubspot', direction: 'both' }));

            await service.markVerifiedByCallback(CONNECTION_ID, 'ingestion-svc', 'nango-7');

            expect(nango.belongsTo).toHaveBeenCalledWith('hubspot', {}, 'nango-7', CONNECTION_ID);
            expect(delegate.updateMany.mock.calls[0][0].data).toEqual({ config: { nangoConnectionId: 'nango-7' } });
        });

        it('then an authorisation made for another connection is refused and nothing changes', async () => {
            const { service, delegate, nango } = harness();
            delegate.findFirst.mockResolvedValue(row({ provider: 'hubspot', direction: 'both' }));
            nango.belongsTo.mockResolvedValue(false);

            await expect(service.markVerifiedByCallback(CONNECTION_ID, 'ingestion-svc', 'nango-7')).rejects.toMatchObject({ status: 400 });
            expect(delegate.updateMany).not.toHaveBeenCalled();
        });

        it('then a later report changes nothing and announces nothing', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(row({ status: 'active' }));
            delegate.updateMany.mockResolvedValueOnce({ count: 0 });

            await expect(service.markVerifiedByCallback(CONNECTION_ID, 'ingestion-svc')).resolves.toEqual({
                connectionId: CONNECTION_ID,
                status: 'active'
            });
            expect(emitted).toHaveLength(0);
        });
    });

    describe('when Event Ingestion resolves a connection', () => {
        it('then it gets the signing secret and, within 24 hours of a rotation, the previous one', async () => {
            const { service, delegate } = harness();
            const until = new Date(Date.now() + 3_600_000);
            delegate.findFirst.mockResolvedValue(
                row({ previousSigningSecretEncrypted: cipher.encrypt('whsec_old_0000000001'), previousSecretValidUntil: until })
            );

            await expect(service.findForReceiver(ConnectionProvider.STRIPE, CONNECTION_ID)).resolves.toMatchObject({
                signingSecret: STRIPE_SECRET,
                previousSigningSecret: 'whsec_old_0000000001',
                previousSecretValidUntil: until,
                direction: 'inbound'
            });
        });

        it('then a previous secret past its 24 hours is not handed out', async () => {
            const { service, delegate } = harness();
            delegate.findFirst.mockResolvedValue(
                row({ previousSigningSecretEncrypted: cipher.encrypt('whsec_old'), previousSecretValidUntil: new Date(Date.now() - 1000) })
            );

            await expect(service.findForReceiver(ConnectionProvider.STRIPE, CONNECTION_ID)).resolves.toMatchObject({ previousSigningSecret: null });
        });

        it('then an outbound-only connection is unknown to the receiver, and nothing outbound is ever in the answer', async () => {
            const { service, delegate } = harness();
            delegate.findFirst.mockResolvedValueOnce(row({ provider: 'zapier', direction: 'outbound' }));
            await expect(service.findForReceiver(ConnectionProvider.ZAPIER, CONNECTION_ID)).resolves.toBeNull();

            delegate.findFirst.mockResolvedValueOnce(
                row({ provider: 'borderless', direction: 'both', credentialsEncrypted: cipher.encrypt('{"apiKey":"borderless-key-1"}') })
            );
            expect(JSON.stringify(await service.findForReceiver(ConnectionProvider.BORDERLESS, CONNECTION_ID))).not.toContain('borderless-key-1');
        });
    });

    describe('when reward- or notification-service reads a credential', () => {
        it('then it gets the outbound credential and the read is audited under the calling service', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(
                row({
                    provider: 'borderless',
                    direction: 'both',
                    status: 'active',
                    credentialsEncrypted: cipher.encrypt('{"apiKey":"borderless-key-1"}')
                })
            );

            await expect(service.credentialFor(CONNECTION_ID, 'payout-worker')).resolves.toMatchObject({
                credentials: { apiKey: 'borderless-key-1' },
                status: 'active'
            });
            expect(emitted[0]).toMatchObject({ name: 'connection.credential_read', event: { userId: 'service:payout-worker' } });
        });

        it('then a credential Nango holds is read there, through the same audited route', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(row({ direction: 'both', status: 'active', config: { nangoConnectionId: 'nango-1' } }));

            await expect(service.credentialFor(CONNECTION_ID, 'reward-svc')).resolves.toMatchObject({ credentials: { apiKey: 'nango-held-key' } });
            expect(emitted[0]!.name).toBe('connection.credential_read');
        });

        it('then a revoked connection is unknown and nothing is audited', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(null);

            await expect(service.credentialFor(CONNECTION_ID, 'payout-worker')).resolves.toBeNull();
            expect(emitted).toHaveLength(0);
        });
    });

    describe('when a service reports a failed outbound job (US1.5.2 AC3)', () => {
        const hubspot = () =>
            row({
                provider: 'hubspot',
                direction: 'both',
                status: 'active',
                signingSecretEncrypted: cipher.encrypt('hubspot_secret_000001'),
                credentialsEncrypted: cipher.encrypt('{"apiKey":"oauth-code-hubspot-01"}')
            });

        it('then connection.sync_failed carries the job and the reason, and the status stays', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(hubspot());

            await expect(
                service.recordSyncFailure(CONNECTION_ID, 'notification-svc', { jobId: 'delivery-1', reason: 'HubSpot 503' })
            ).resolves.toEqual({
                connectionId: CONNECTION_ID,
                status: 'active'
            });
            expect(emitted).toEqual([
                {
                    name: 'connection.sync_failed',
                    event: expect.objectContaining({
                        payload: {
                            connectionId: CONNECTION_ID,
                            provider: 'hubspot',
                            direction: 'both',
                            status: 'active',
                            jobId: 'delivery-1',
                            reason: 'HubSpot 503'
                        },
                        userId: 'service:notification-svc'
                    })
                }
            ]);
            expect(delegate.update).not.toHaveBeenCalled();
            expect(delegate.updateMany).not.toHaveBeenCalled();
        });

        it('then any of the connection’s own credentials quoted in the reason is redacted before it travels', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(hubspot());

            await service.recordSyncFailure(CONNECTION_ID, 'notification-svc', {
                jobId: 'delivery-2',
                reason: 'token oauth-code-hubspot-01 refused; secret hubspot_secret_000001 unknown'
            });

            expect(emitted[0]!.event.payload!['reason']).toBe('token [redacted] refused; secret [redacted] unknown');
        });

        it('then either half of a Chargebee basic-auth pair is redacted too', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(row({ provider: 'chargebee', signingSecretEncrypted: cipher.encrypt('cb-user-01:cb-password-01') }));

            await service.recordSyncFailure(CONNECTION_ID, 'notification-svc', { jobId: 'j', reason: 'user cb-user-01 / cb-password-01' });

            expect(emitted[0]!.event.payload!['reason']).toBe('user [redacted] / [redacted]');
        });

        it('then an unknown or revoked connection is unknown and nothing is emitted', async () => {
            const { service, delegate, emitted } = harness();
            delegate.findFirst.mockResolvedValue(null);

            await expect(service.recordSyncFailure(CONNECTION_ID, 'notification-svc', { jobId: 'j', reason: 'r' })).resolves.toBeNull();
            expect(emitted).toHaveLength(0);
        });
    });

    describe('when the Owner revokes one', () => {
        it('then it is marked revoked, announced, and Event Ingestion is told through the shared Redis', async () => {
            const { service, delegate, scopedFindFirst, emitted, redisSet } = harness();
            scopedFindFirst.mockResolvedValue(row());

            await service.revoke(CONNECTION_ID, 'user-1');

            expect(delegate.update.mock.calls[0][0].data).toMatchObject({ status: 'revoked', revokedAt: expect.any(Date) });
            expect(emitted[0]).toMatchObject({ name: 'connection.revoked', event: { payload: { status: 'revoked', direction: 'inbound' } } });
            expect(redisSet).toHaveBeenCalledWith(`connection-revoked:${CONNECTION_ID}`, '1', 'EX', 3600);
        });

        it('then the credential Nango holds is deleted there', async () => {
            const { service, scopedFindFirst, nango } = harness();
            scopedFindFirst.mockResolvedValue(row({ config: { nangoConnectionId: 'nango-1' } }));

            await service.revoke(CONNECTION_ID, 'user-1');

            expect(nango.remove).toHaveBeenCalledWith({ connectionId: 'nango-1', providerConfigKey: 'stripe' });
        });
    });
});
