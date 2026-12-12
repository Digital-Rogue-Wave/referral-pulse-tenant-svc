import { PlatformAccessService } from './platform-access.service';

const ADMIN = { userId: '', tenantId: '', identityId: 'staff-1', source: 'platform' as const };

const harness = (options: { aal?: string; tenant?: object | null; required?: string } = {}) => {
    const expiresAt = new Date('2026-12-12T10:15:00Z');
    const emit = jest.fn();
    const issuePlatformAccess = jest.fn().mockReturnValue({ token: 'platform.jwt', expiresAt });
    const runWithContext = jest.fn((_: unknown, work: () => Promise<unknown>) => work());
    const service = new PlatformAccessService(
        { $transaction: (fn: () => unknown) => fn() } as never,
        {
            tenant: { findUnique: () => Promise.resolve(options.tenant === undefined ? { status: 'active', deletedAt: null } : options.tenant) }
        } as never,
        { snapshot: () => ({}), runWithContext } as never,
        { newestSessionOf: () => Promise.resolve(options.aal ? { authenticatedAt: new Date(), aal: options.aal } : null) } as never,
        { issuePlatformAccess } as never,
        { emitAfterCommit: emit } as never,
        { getOrThrow: () => options.required ?? 'aal2' } as never
    );
    return { service, emit, issuePlatformAccess, runWithContext, expiresAt };
};

describe('PlatformAccessService (v5.5 US1.2.13)', () => {
    it('mints a token for one tenant and announces it in that tenant', async () => {
        const { service, emit, issuePlatformAccess, runWithContext, expiresAt } = harness({ aal: 'aal2' });

        await expect(service.grant('t1', ADMIN)).resolves.toEqual({ token: 'platform.jwt', expiresAt });

        expect(issuePlatformAccess).toHaveBeenCalledWith(
            'staff:staff-1',
            expect.objectContaining({ tenant_id: 't1', source: 'platform', actor: 'super_admin:staff-1' })
        );
        expect(runWithContext.mock.calls[0]![0]).toEqual({ tenantId: 't1' });
        expect(emit).toHaveBeenCalledWith(
            'platform.access_granted',
            expect.objectContaining({ superAdminId: 'staff-1', tenantId: 't1', expiresAt, userId: 'staff:staff-1' })
        );
    });

    it.each([['aal1'], [undefined]])('refuses a Super Admin whose session is %p', async (aal) => {
        const { service, issuePlatformAccess } = harness({ aal });

        await expect(service.grant('t1', ADMIN)).rejects.toMatchObject({ status: 403 });
        expect(issuePlatformAccess).not.toHaveBeenCalled();
    });

    it('takes a one-factor session only where the environment says so', async () => {
        await expect(harness({ aal: 'aal1', required: 'aal1' }).service.grant('t1', ADMIN)).resolves.toHaveProperty('token');
    });

    it.each([
        ['an unknown tenant', null, 404],
        ['a closed tenant', { status: 'closed', deletedAt: new Date() }, 409]
    ])('refuses %s', async (_, tenant, status) => {
        await expect(harness({ aal: 'aal2', tenant }).service.grant('t1', ADMIN)).rejects.toMatchObject({ status });
    });
});
