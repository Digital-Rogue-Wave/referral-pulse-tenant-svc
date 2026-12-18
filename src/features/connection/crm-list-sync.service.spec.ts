import { CrmListSyncService } from './crm-list-sync.service';

const CAMPAIGN = '01HQZX000000000000000CAM';
const hubspot = (overrides: object = {}) => ({
    id: 'conn-1',
    tenantId: 't1',
    provider: 'hubspot',
    status: 'active',
    config: { nangoConnectionId: 'n-1' },
    ...overrides
});

const harness = (connection: object) => {
    const post = jest.fn().mockResolvedValue({ data: {} });
    const nango = {
        refOf: () => ({ connectionId: 'n-1', providerConfigKey: 'hubspot' }),
        hubSpotLists: jest.fn().mockResolvedValue([{ id: '1', name: 'Customers', size: 42 }])
    };
    const service = new CrmListSyncService(
        { findLive: jest.fn().mockResolvedValue(connection) } as never,
        nango as never,
        { post } as never,
        { authorization: () => Promise.resolve('Bearer svc') } as never,
        { getOrThrow: () => ({ notifications: { url: 'http://notification', timeout: 5000 } }) } as never,
        { setContext: jest.fn(), log: jest.fn(), error: jest.fn() } as never
    );
    return { service, post };
};

const sync = { listId: '1', campaignId: CAMPAIGN, lawfulBasisConfirmed: true };

describe('Enrolling a CRM list into a campaign (v5.5 US1.5.11)', () => {
    it('lists what the CRM holds', async () => {
        await expect(harness(hubspot()).service.lists('conn-1')).resolves.toEqual([{ id: '1', name: 'Customers', size: 42 }]);
    });

    it('hands the list to notification-service under the import id it answers', async () => {
        const { service, post } = harness(hubspot());

        const { importId } = await service.start('conn-1', sync, 'u1');

        expect(post).toHaveBeenCalledWith(
            'http://notification/api/v1/internal/crm-list-syncs',
            {
                import_id: importId,
                tenant_id: 't1',
                connection_id: 'conn-1',
                provider: 'hubspot',
                list_id: '1',
                campaign_id: CAMPAIGN,
                attribute_mapping: {},
                requested_by: 'u1'
            },
            expect.objectContaining({ headers: { Authorization: 'Bearer svc' }, retries: 0 })
        );
    });

    it.each([[undefined], [false]])('starts nothing when the lawful basis is %p', async (lawfulBasisConfirmed) => {
        const { service, post } = harness(hubspot());

        await expect(service.start('conn-1', { ...sync, lawfulBasisConfirmed }, 'u1')).rejects.toMatchObject({
            code: 'lawful_basis_required',
            status: 422
        });
        expect(post).not.toHaveBeenCalled();
    });

    it.each([
        ['one that is not active', hubspot({ status: 'pending_verification' }), 409],
        ['a Stripe connection', hubspot({ provider: 'stripe' }), 400],
        ['Salesforce, which comes in Lot 1', hubspot({ provider: 'salesforce' }), 400]
    ])('refuses %s', async (_, connection, status) => {
        const { service } = harness(connection);

        await expect(service.lists('conn-1')).rejects.toMatchObject({ status });
        await expect(service.start('conn-1', sync, 'u1')).rejects.toMatchObject({ status });
    });

    it('passes on that the campaign takes no enrollment, and answers 503 for any other failure', async () => {
        const { service, post } = harness(hubspot());

        post.mockRejectedValueOnce({ response: { status: 422 } });
        await expect(service.start('conn-1', sync, 'u1')).rejects.toMatchObject({ code: 'campaign_not_accepting_enrollments', status: 422 });
        post.mockRejectedValueOnce({ response: { status: 404 } });
        await expect(service.start('conn-1', sync, 'u1')).rejects.toMatchObject({ status: 503 });
    });
});
