/**
 * Cucumber Lifecycle Hooks
 *
 * BeforeAll  — boots NestJS test app once, registers nock interceptors
 * AfterAll   — closes the app, cleans up nock and Prisma connections
 *
 * Tagged Before/After — create / destroy fixture tenants per scenario
 */

import { BeforeAll, AfterAll, Before, After, setDefaultTimeout } from '@cucumber/cucumber';
import { bootstrapTestApp, teardownTestApp } from './app.bootstrap';
import { resetNango } from './nango.fake';
import { forgetSetupIdentities, setupNock, stubKratosIdentity, teardownNock } from './nock.setup';
import { BDD_OWNER } from './jwt.helper';
import {
    createSuspendedTenant,
    createLockedTenant,
    createActiveTenant,
    cleanupTenant,
    setActiveSubscription,
    clearInvitationsByEmails,
    seedPendingInvitation,
    cleanupInvitationFlow,
    disconnectFixturesPrisma,
    ensureMember,
    clearBddIdempotencyKeys,
    clearApiKeysByCreator,
    clearBddStripeEvents,
    captureTenantState,
    restoreTenantState,
    type TenantStateSnapshot,
    FIXTURE_IDS
} from './db.fixtures';
import type { BddWorldInterface } from './world';

// Give each scenario up to 30 s (NestJS boot + DB round-trips)
setDefaultTimeout(30_000);

// The default tenant the billing.feature Background authenticates as.
const DEFAULT_TENANT_ID = 'default-tenant';
const DEFAULT_TENANT_CLEANUP_TAGS = '@api-keys or @tenant-settings or @needs-clean-invitations or @needs-active-subscription or @billing';
const BDD_INVITATION_EMAILS = ['newteammate@acme.com', 'invitee-bdd@acme.com', 'intruder-bdd@acme.com'];
const INVITE_TOKEN = 'bdd-invite-token';
const INVITEE_EMAIL = 'invitee-bdd@acme.com';
const INVITEE_KRATOS_ID = 'kratos-invitee-bdd';

let suiteTenantState: TenantStateSnapshot | null = null;

// ─── Suite lifecycle ──────────────────────────────────────────────────────────

BeforeAll(async function () {
    // nock MUST be set up before the app boots so the JWKS intercept is in place
    setupNock();
    await bootstrapTestApp();
    // Every "valid JWT for tenant default-tenant" acts as this Owner.
    await ensureMember({ tenantId: DEFAULT_TENANT_ID, ...BDD_OWNER, role: 'owner' });

    // Remove only artifacts owned by this BDD suite; never the shared tenant's baseline rows.
    await clearApiKeysByCreator(DEFAULT_TENANT_ID, BDD_OWNER.userId);
    await clearInvitationsByEmails(DEFAULT_TENANT_ID, BDD_INVITATION_EMAILS);
    await cleanupInvitationFlow({ tenantId: DEFAULT_TENANT_ID, token: INVITE_TOKEN, kratosIdentityId: INVITEE_KRATOS_ID });
    await clearBddIdempotencyKeys(DEFAULT_TENANT_ID);
    await clearBddStripeEvents();
    suiteTenantState = await captureTenantState(DEFAULT_TENANT_ID, BDD_OWNER.userId);
});

AfterAll(async function () {
    await cleanupInvitationFlow({ tenantId: DEFAULT_TENANT_ID, token: INVITE_TOKEN, kratosIdentityId: INVITEE_KRATOS_ID });
    if (suiteTenantState) {
        await restoreTenantState(DEFAULT_TENANT_ID, suiteTenantState, BDD_OWNER.userId);
        suiteTenantState = null;
    }
    await teardownTestApp();
    teardownNock();
    await disconnectFixturesPrisma();
});

Before(function () {
    resetNango();
    forgetSetupIdentities();
});

// ─── Shared-tenant snapshot ───────────────────────────────────────────────────

Before({ tags: DEFAULT_TENANT_CLEANUP_TAGS }, async function (this: BddWorldInterface) {
    this.defaultTenantState = await captureTenantState(DEFAULT_TENANT_ID, BDD_OWNER.userId);
});

After({ tags: DEFAULT_TENANT_CLEANUP_TAGS }, async function (this: BddWorldInterface) {
    if (!this.defaultTenantState) return;
    await restoreTenantState(DEFAULT_TENANT_ID, this.defaultTenantState, BDD_OWNER.userId);
    this.defaultTenantState = null;
});

// ─── Fixture: clean invitations for the default tenant (idempotent re-runs) ──────

Before({ tags: '@needs-clean-invitations' }, async function () {
    await clearInvitationsByEmails(DEFAULT_TENANT_ID, BDD_INVITATION_EMAILS);
});

// ─── Fixture: a pending invitation for the accept flow ───────────────────────────
// Token/email/kratos-id are shared with invitation.feature + the invitee-token step.
Before({ tags: '@needs-pending-invitation' }, async function () {
    stubKratosIdentity(INVITEE_KRATOS_ID, INVITEE_EMAIL);
    await cleanupInvitationFlow({ tenantId: DEFAULT_TENANT_ID, token: INVITE_TOKEN, kratosIdentityId: INVITEE_KRATOS_ID });
    await seedPendingInvitation({ tenantId: DEFAULT_TENANT_ID, email: INVITEE_EMAIL, token: INVITE_TOKEN, role: 'operator' });
});

After({ tags: '@needs-pending-invitation' }, async function () {
    await cleanupInvitationFlow({ tenantId: DEFAULT_TENANT_ID, token: INVITE_TOKEN, kratosIdentityId: INVITEE_KRATOS_ID });
});

// ─── Fixture: suspended tenant ────────────────────────────────────────────────

Before({ tags: '@needs-suspended-tenant' }, async function (this: BddWorldInterface) {
    await createSuspendedTenant(FIXTURE_IDS.suspended);
    this.currentTenantId = FIXTURE_IDS.suspended;
});

After({ tags: '@needs-suspended-tenant' }, async function (this: BddWorldInterface) {
    if (this.currentTenantId) {
        await cleanupTenant(this.currentTenantId);
        this.currentTenantId = null;
    }
});

// ─── Fixture: locked tenant ───────────────────────────────────────────────────

Before({ tags: '@needs-locked-tenant' }, async function (this: BddWorldInterface) {
    await createLockedTenant(FIXTURE_IDS.locked);
    this.currentTenantId = FIXTURE_IDS.locked;
});

After({ tags: '@needs-locked-tenant' }, async function (this: BddWorldInterface) {
    if (this.currentTenantId) {
        await cleanupTenant(this.currentTenantId);
        this.currentTenantId = null;
    }
});

// ─── Fixture: active subscription (default tenant) ────────────────────────────

Before({ tags: '@needs-active-subscription' }, async function () {
    await setActiveSubscription(DEFAULT_TENANT_ID);
});

// ─── Fixture: active tenant ───────────────────────────────────────────────────

Before({ tags: '@needs-active-tenant' }, async function (this: BddWorldInterface) {
    await createActiveTenant(FIXTURE_IDS.active);
    this.currentTenantId = FIXTURE_IDS.active;
});

After({ tags: '@needs-active-tenant' }, async function (this: BddWorldInterface) {
    if (this.currentTenantId) {
        await cleanupTenant(this.currentTenantId);
        this.currentTenantId = null;
    }
});
