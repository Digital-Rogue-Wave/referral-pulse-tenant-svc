import { BadRequestException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { ulid } from 'ulid';
import { ConfigService } from '@nestjs/config';
import type { AllConfigType } from '@config/config.type';
import { Prisma, type Tenant } from '@prisma-gen/generated/client';
import type { BaseDomainEvent } from '@domains/common/events';

import type { IAuthenticatedUser } from '@app/types';

import { DatabaseService } from '@app/database/database.service';
import { scopeTransactionToTenant } from '@app/database/scope-transaction';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { DateService } from '@common/helper/date.service';
import { KratosService } from '@common/auth/kratos.service';
import { BaseException } from '@common/exceptions/base.exceptions';

import { SubdomainService } from '../dns/subdomain.service';
import { DnsVerificationService } from '../dns/dns-verification.service';
import { FilesService } from '../files/files.service';
import { UsersService, MemberIdentity } from '../users/users.service';
import { WidgetSecretVault } from './widget-secret.vault';
import { BillingPlanEnum } from '@common/enums/billing.enum';

import {
    CreateTenantDto,
    UpdateTenantDto,
    TransferOwnershipDto,
    ScheduleDeletionDto,
    CancelDeletionDto,
    LockTenantDto,
    UnlockTenantDto,
    TenantResponse,
    TenantProfileResponse,
    DomainStatusResponse,
    SubdomainAvailabilityResponse,
    DeletionScheduledResponse,
    tenantResponseMapper,
    TenantStatus,
    UpdateTenantSettingsDto,
    TenantSettingsResponse,
    TenantRecordResponse,
    PayoutSchedule,
    SignupSource,
    CloseTenantDto,
    TenantClosureResponse,
    CLOSURE_EXPORT_WINDOW_DAYS
} from '@domains/tenant';
import { toAuditActor } from '@common/events/actor';

import {
    TenantCreatedEvent,
    TenantUpdatedEvent,
    TenantSettingsUpdatedEvent,
    TenantDeletedEvent,
    TenantSuspendedEvent,
    TenantUnsuspendedEvent,
    TenantLockedEvent,
    TenantUnlockedEvent,
    TenantDeletionScheduledEvent,
    TenantDeletionCancelledEvent,
    TenantOwnershipTransferredEvent,
    TenantDomainVerifiedEvent,
    TenantClosingEvent,
    TenantClosureCancelledEvent,
    TenantEvents
} from '@domains/tenant/events/tenant.events';

/** Default trial period in days */
const TRIAL_PERIOD_DAYS = 14;

/** Default days until deletion after scheduling */
const DEFAULT_DELETION_DAYS = 30;

@Injectable()
export class TenantService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly tenantContext: TenantContextService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly logger: AppLoggerService,
        private readonly dateService: DateService,
        private readonly subdomainService: SubdomainService,
        private readonly dnsVerificationService: DnsVerificationService,
        private readonly filesService: FilesService,
        private readonly kratos: KratosService,
        private readonly usersService: UsersService,
        private readonly config: ConfigService<AllConfigType>,
        private readonly widgetSecretVault: WidgetSecretVault
    ) {
        this.logger.setContext(TenantService.name);
    }

    // =========================================================
    // Read
    // =========================================================

    /**
     * Find a tenant by ID without any tenant-scoping.
     * Used by guards and processors that operate outside of a tenant context.
     */
    async findOneById(id: string): Promise<Tenant | null> {
        return this.prisma.tenant.findUnique({
            where: { id, deletedAt: null }
        });
    }

    /**
     * Find a tenant or throw 404.
     */
    async findOneOrFail(id: string): Promise<Tenant> {
        const tenant = await this.findOneById(id);
        if (!tenant) {
            throw new NotFoundException(`Tenant ${id} not found`);
        }
        return tenant;
    }

    /**
     * Get full profile of the current tenant (from context).
     */
    async getProfile(): Promise<TenantProfileResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.findOneOrFail(tenantId);
        return tenantResponseMapper.toResponse(tenant) as TenantProfileResponse;
    }

    /**
     * `GET /v1/tenant` (v5.3 API §3.17): the tenant record; `plan` is the row's own, kept in step by the billing webhook.
     * `card_on_file` is whether Stripe reported a card, never the card itself.
     */
    async getRecord(): Promise<TenantRecordResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.prisma.tenant.findFirst({
            where: { id: tenantId, deletedAt: null },
            select: {
                id: true,
                name: true,
                slug: true,
                billingCountry: true,
                retentionMonths: true,
                dataRegion: true,
                plan: true,
                planState: true,
                trialEndsAt: true,
                cardOnFileAt: true,
                websiteUrl: true,
                brand: true,
                payoutSchedule: true
            }
        });
        if (!tenant) {
            throw new NotFoundException(`Tenant ${tenantId} not found`);
        }
        const { cardOnFileAt, brand, payoutSchedule, ...record } = tenant;
        return {
            ...record,
            cardOnFile: cardOnFileAt !== null,
            brand: (brand as TenantRecordResponse['brand']) ?? null,
            payoutSchedule: payoutSchedule as PayoutSchedule
        };
    }

    /**
     * Get custom domain status for the current tenant.
     */
    async getDomainStatus(): Promise<DomainStatusResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.findOneOrFail(tenantId);

        return {
            customDomain: tenant.customDomain ?? null,
            domainVerificationStatus: tenant.domainVerificationStatus ?? null,
            domainVerificationToken: tenant.domainVerificationToken ?? undefined
        };
    }

    /**
     * Check whether a subdomain is available.
     */
    async checkSubdomainAvailability(subdomain: string): Promise<SubdomainAvailabilityResponse> {
        const result = await this.subdomainService.checkSubdomain(subdomain);

        return {
            subdomain,
            available: result.available ?? false,
            message: result.message
        };
    }

    // =========================================================
    // Create
    // =========================================================

    /**
     * Onboards a new tenant: the tenant, its Owner membership and the role projection are created in one
     * transaction, so a tenant can never exist without an Owner. Keto grants follow from the
     * `tenant.created` / `user.registered` events.
     *
     * Deduplicated on the Ory identity (one identity, one tenant): a replayed Kratos web hook gets the
     * existing tenant back (`onExisting: 'return'`); a user who already has a tenant and asks for another
     * gets a 409 (`'conflict'`).
     */
    async create(
        data: { name: string; slug?: string; billingCountry?: string | null; websiteUrl?: string },
        owner: MemberIdentity,
        options: { file?: Express.Multer.File | Express.MulterS3.File; onExisting: 'return' | 'conflict' }
    ): Promise<TenantResponse> {
        const existing = await this.prisma.user.findUnique({
            where: { kratosIdentityId: owner.identityId },
            select: { tenantId: true, deletedAt: true }
        });
        if (existing && !existing.deletedAt) {
            if (options.onExisting === 'conflict') {
                throw new BaseException('duplicate_resource', 'You already belong to a tenant', HttpStatus.CONFLICT);
            }
            return tenantResponseMapper.toResponse(await this.findOneOrFail(existing.tenantId));
        }

        const id = ulid();
        const ownerUserId = ulid();
        const slug = await this.freeSlug(data.name, id, data.slug);
        const imageId = options.file ? await this.uploadLogo(id, options.file) : undefined;

        const { tenant, ownerUser } = await this.prisma.$transaction(async (tx) => {
            const { tenant: created } = await this.insertTenant(tx, {
                id,
                name: data.name,
                slug,
                billingCountry: data.billingCountry ?? null,
                websiteUrl: data.websiteUrl,
                imageId,
                ownerUserId,
                signupSource: SignupSource.SELF_SERVICE
            });
            const createdOwner = await this.usersService.createOwner(tx, created.id, owner, ownerUserId);
            return { tenant: created, ownerUser: createdOwner };
        });

        this.logger.log('Tenant created', { tenantId: tenant.id, slug: tenant.slug, ownerUserId: ownerUser.id });
        return tenantResponseMapper.toResponse(tenant);
    }

    /**
     * The requested slug (409 when another tenant uses it), or one derived from the name. A derived slug is a
     * convenience and must never stop a sign-up: when two companies share a name, the second one's slug gets the
     * random end of its ULID (`acme-4f7k2q`).
     */
    async freeSlug(name: string, id: string, requested?: string): Promise<string> {
        if (requested) {
            return this.assertSlugFree(requested);
        }
        const derived = this.generateSlug(name, id);
        if (!(await this.isSlugTaken(derived))) {
            return derived;
        }
        return this.assertSlugFree(`${derived.slice(0, 25)}-${id.slice(-6).toLowerCase()}`);
    }

    private async assertSlugFree(slug: string): Promise<string> {
        if (await this.isSlugTaken(slug)) {
            throw new BaseException('duplicate_resource', `Slug "${slug}" is already in use`, HttpStatus.CONFLICT, 'slug');
        }
        return slug;
    }

    private async isSlugTaken(slug: string): Promise<boolean> {
        return (await this.prisma.tenant.count({ where: { slug } })) > 0;
    }

    /**
     * Writes the tenant row inside the caller's transaction and queues `tenant.created`. The caller adds the Owner
     * (self-onboarding) or the Owner's invitation (platform admin).
     */
    async insertTenant(
        tx: Prisma.TransactionClient,
        params: {
            id: string;
            name: string;
            slug: string;
            /** v5.3 DB Model §3: not asked at signup; set later from Stripe or Settings → Billing. */
            billingCountry: string | null;
            websiteUrl?: string;
            /** v5.3 platform create: the plan the tenant starts on (the column's default, trial, when omitted). */
            plan?: BillingPlanEnum;
            imageId?: string;
            /** Chosen by the caller, which writes the Owner (or the Owner's invitation) with it next: `tenant.created` names it and is queued first. */
            ownerUserId: string;
            signupSource: SignupSource;
            actingUserId?: string;
        }
    ): Promise<{ tenant: Tenant }> {
        const trialStartedAt = this.dateService.nowMoment().toDate();
        const trialEndsAt = this.dateService.nowMoment().add(TRIAL_PERIOD_DAYS, 'days').toDate();
        const created = await tx.tenant.create({
            data: {
                id: params.id,
                name: params.name,
                slug: params.slug,
                billingCountry: params.billingCountry?.toUpperCase() ?? null,
                websiteUrl: params.websiteUrl ?? null,
                ...(params.plan ? { plan: params.plan } : {}),
                signupSource: params.signupSource,
                imageId: params.imageId ?? null,
                status: TenantStatus.ACTIVE,
                paymentStatus: 'active',
                trialStartedAt,
                trialEndsAt,
                // The secret the tenant's backend signs widget identity tokens with and Event
                // Ingestion verifies them with (API Contract Â§4.1). Set here rather than as a
                // column default so rotation has one home in application code, and set at
                // creation because ingestion fails closed: a tenant without one has a widget
                // that silently never renders (NOTE.md Â§V5.22). Sealed at rest (US1.5.4 F5); one `kid` (v5.2 US1.5.5).
                widgetSigningSecrets: this.widgetSecretVault.toColumn([this.widgetSecretVault.mint(new Date()).stored])
            }
        });
        // Everything the caller writes next in this transaction belongs to the new tenant (row-level security).
        await scopeTransactionToTenant(tx, created.id);
        // Emitted before the owner's user.registered so the tenant's Keto grants are queued first.
        this.txEventEmitter.emitAfterCommit(
            TenantEvents.CREATED,
            new TenantCreatedEvent(
                created.id,
                created.id,
                created.name,
                created.slug,
                params.ownerUserId,
                trialStartedAt,
                trialEndsAt,
                params.actingUserId,
                {
                    dataRegion: created.dataRegion,
                    retentionMonths: created.retentionMonths
                },
                { plan: created.plan, billingCountry: created.billingCountry },
                { source: params.signupSource, websiteUrl: created.websiteUrl }
            )
        );
        return { tenant: created };
    }

    /** Self-service tenant creation by a signed-in identity that has no tenant yet. */
    async createForIdentity(
        identityId: string,
        data: Pick<CreateTenantDto, 'name' | 'slug' | 'billingCountry'>,
        file?: Express.Multer.File | Express.MulterS3.File
    ): Promise<TenantResponse> {
        const owner = await this.usersService.identityOf(identityId);
        return this.create(data, owner, { file, onExisting: 'conflict' });
    }

    /** The tenant row does not exist yet, but its id is known â€” upload under that tenant so the file is scoped to it. */
    private async uploadLogo(tenantId: string, file: Express.Multer.File | Express.MulterS3.File): Promise<string | undefined> {
        try {
            const uploaded = await this.tenantContext.runWithContext({ tenantId, userId: 'system' }, () => this.filesService.uploadFile(file));
            return uploaded.id;
        } catch (err) {
            this.logger.warn('Failed to upload tenant logo, continuing without image', { error: err instanceof Error ? err.message : String(err) });
            return undefined;
        }
    }

    // =========================================================
    // Update
    // =========================================================

    /**
     * Update current tenant's settings (aware context).
     */
    async update(dto: UpdateTenantDto, user: IAuthenticatedUser, file?: Express.Multer.File | Express.MulterS3.File): Promise<TenantResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.findOneOrFail(tenantId);

        const updateData: Record<string, unknown> = {};
        const changes: Record<string, { from: unknown; to: unknown }> = {};

        if (dto.name !== undefined && dto.name !== tenant.name) {
            updateData.name = dto.name;
            changes.name = { from: tenant.name, to: dto.name };
        }

        if (dto.customDomain !== undefined && dto.customDomain !== tenant.customDomain) {
            this.assertCustomDomainsEnabled();
            updateData.customDomain = dto.customDomain;
            updateData.domainVerificationStatus = 'pending';
            updateData.domainVerificationToken = ulid();
            changes.customDomain = { from: tenant.customDomain, to: dto.customDomain };
        }

        if (file) {
            try {
                const uploaded = await this.filesService.uploadFile(file);
                updateData.imageId = uploaded.id;
                changes.imageId = { from: tenant.imageId, to: uploaded.id };
            } catch (err) {
                this.logger.warn('Failed to upload tenant logo, continuing without image update', {
                    error: err instanceof Error ? err.message : String(err)
                });
            }
        }

        if (Object.keys(updateData).length === 0) {
            return tenantResponseMapper.toResponse(tenant);
        }

        const updated = await this.applyChange(tenantId, updateData, (row) => [
            TenantEvents.UPDATED,
            new TenantUpdatedEvent(row.id, row.id, changes, user.userId)
        ]);

        this.logger.log(`Tenant updated: ${tenantId}`, { tenantId, changes: Object.keys(changes) });

        return tenantResponseMapper.toResponse(updated);
    }

    // =========================================================
    // Owner settings â€” PATCH /v1/tenant/settings (E1 decision D8)
    // =========================================================

    async getSettings(): Promise<TenantSettingsResponse> {
        return toTenantSettings(await this.findOneOrFail(this.tenantContext.getTenantId()!));
    }

    /**
     * The Owner settings in one audited change (v5.2 API Â§3.17): billing country, legal address, VAT id and raw-data
     * retention. `tenant.settings_updated` names the changed fields with a snapshot of the billing country and the
     * retention window (Event Model Â§5.11). A retention outside 6â€“36 months is semantically invalid: 422.
     */
    async updateSettings(dto: UpdateTenantSettingsDto, user: IAuthenticatedUser): Promise<TenantSettingsResponse> {
        assertRetentionInRange(dto.retentionMonths);
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.findOneOrFail(tenantId);
        const changes = settingsChanges(tenant, dto);
        if (Object.keys(changes).length === 0) {
            return toTenantSettings(tenant);
        }
        if (changes.payoutSchedule) {
            await this.assertMoneyChangeConfirmed(user, tenantId, dto.password);
        }
        const updateData = Object.fromEntries(
            Object.entries(changes).map(([field, change]) => [field, change.to === null && JSON_SETTINGS.has(field) ? Prisma.DbNull : change.to])
        );
        const updated = await this.applyChange(tenantId, updateData, (row) => [
            TenantEvents.SETTINGS_UPDATED,
            new TenantSettingsUpdatedEvent(
                row.id,
                row.id,
                changes,
                {
                    billingCountry: row.billingCountry,
                    retentionMonths: row.retentionMonths,
                    websiteUrl: row.websiteUrl,
                    brand: (row.brand as TenantSettingsUpdatedEvent['snapshot']['brand']) ?? null,
                    payoutSchedule: row.payoutSchedule
                },
                user.userId
            )
        ]);
        this.logger.log(`Tenant settings updated: ${tenantId}`, { tenantId, changes: Object.keys(changes) });
        return toTenantSettings(updated);
    }

    /**
     * Verify the custom domain TXT record for the current tenant.
     */
    async verifyCustomDomain(): Promise<TenantResponse> {
        this.assertCustomDomainsEnabled();
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.findOneOrFail(tenantId);

        if (!tenant.customDomain) {
            throw new BadRequestException('No custom domain configured for this tenant');
        }

        if (!tenant.domainVerificationToken) {
            throw new BadRequestException('No verification token found; please re-add the domain to regenerate it');
        }

        const result = await this.dnsVerificationService.verifyTxtRecord(tenant.customDomain, tenant.domainVerificationToken);

        const newStatus = result.verified ? 'verified' : 'failed';

        const domain = tenant.customDomain;
        const updated = await this.applyChange(tenantId, { domainVerificationStatus: newStatus }, (row) =>
            result.verified
                ? [TenantEvents.DOMAIN_VERIFIED, new TenantDomainVerifiedEvent(row.id, row.id, domain, this.dateService.nowMoment().toDate())]
                : null
        );

        return tenantResponseMapper.toResponse(updated);
    }

    /**
     * Transfer ownership of the current tenant to another member (membership change lives in UsersService).
     */
    async transferOwnership(dto: TransferOwnershipDto, user: IAuthenticatedUser): Promise<void> {
        await this.usersService.transferOwnership(user, dto.newOwnerId);
    }

    // =========================================================
    // Deletion lifecycle
    // =========================================================

    /**
     * Schedule soft-deletion of the current tenant.
     */
    async scheduleDeletion(dto: ScheduleDeletionDto, user: IAuthenticatedUser): Promise<DeletionScheduledResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        await this.findOneOrFail(tenantId);

        const days = dto.daysUntilDeletion ?? DEFAULT_DELETION_DAYS;
        const deletionScheduledAt = this.dateService.nowMoment().toDate();
        const executionDate = this.dateService.nowMoment().add(days, 'days').toDate();
        const reason = dto.reason ?? 'User requested deletion';

        const updated = await this.applyChange(tenantId, { deletionScheduledAt, deletionDueAt: executionDate, deletionReason: reason }, () => [
            TenantEvents.DELETION_SCHEDULED,
            new TenantDeletionScheduledEvent(tenantId, tenantId, deletionScheduledAt, executionDate, reason, user.userId)
        ]);

        this.logger.log(`Tenant deletion scheduled: ${tenantId}`, { tenantId, executionDate });

        return {
            tenantId,
            deletionScheduledAt: updated.deletionScheduledAt!,
            deletionDueAt: updated.deletionDueAt!,
            deletionReason: updated.deletionReason
        };
    }

    /**
     * Cancel a scheduled deletion for the current tenant.
     */
    async cancelDeletion(_dto: CancelDeletionDto, user: IAuthenticatedUser): Promise<void> {
        const tenantId = this.tenantContext.getTenantId()!;
        await this.findOneOrFail(tenantId);

        await this.applyChange(tenantId, { deletionScheduledAt: null, deletionDueAt: null, deletionReason: null }, () => [
            TenantEvents.DELETION_CANCELLED,
            new TenantDeletionCancelledEvent(tenantId, tenantId, this.dateService.nowMoment().toDate(), user.userId)
        ]);

        this.logger.log(`Tenant deletion cancelled: ${tenantId}`, { tenantId });
    }

    // =========================================================
    // Account closure (v5.3 Product Spec R-ACT-12)
    // =========================================================

    /**
     * `POST /v1/tenant/close`: the Owner closes the account, password asked again. The status becomes `closing` and a
     * 30-day read-and-export window opens; when it ends the deletion sweep removes the data and emits `tenant.closed`.
     */
    async close(dto: CloseTenantDto, user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        await this.assertPasswordConfirmed(user, tenantId, dto.password);
        return this.startClosure(tenantId, user);
    }

    /** `POST /platform/v1/tenants/{id}/close`: a Super Admin closes an account on the client's request — the same flow. */
    async closeAsAdmin(tenantId: string, user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        return this.startClosure(tenantId, user);
    }

    /** `POST /v1/tenant/close/cancel`: during the export window the account goes back to `active`. */
    async cancelClosure(user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        const tenantId = this.tenantContext.getTenantId()!;
        const tenant = await this.findOneOrFail(tenantId);
        if (tenant.status !== TenantStatus.CLOSING) {
            throw new BaseException('state_conflict', 'This account is not closing', HttpStatus.CONFLICT);
        }
        const updated = await this.applyChange(tenantId, { status: TenantStatus.ACTIVE, closingAt: null, exportWindowEndsAt: null }, () => [
            TenantEvents.CLOSURE_CANCELLED,
            new TenantClosureCancelledEvent(tenantId, tenantId, user.userId || undefined)
        ]);
        this.logger.log(`Tenant closure cancelled: ${tenantId}`, { tenantId });
        return closureOf(updated);
    }

    private async startClosure(tenantId: string, user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        const tenant = await this.findOneOrFail(tenantId);
        if (tenant.status !== TenantStatus.ACTIVE) {
            throw new BaseException('state_conflict', `The account cannot be closed while ${tenant.status}`, HttpStatus.CONFLICT);
        }
        const actor = user.userId || (user.identityId ? `staff:${user.identityId}` : undefined);
        const closingAt = this.dateService.nowMoment().toDate();
        const exportWindowEndsAt = this.dateService.nowMoment().add(CLOSURE_EXPORT_WINDOW_DAYS, 'days').toDate();
        const updated = await this.applyChange(tenantId, { status: TenantStatus.CLOSING, closingAt, exportWindowEndsAt }, () => [
            TenantEvents.CLOSING,
            new TenantClosingEvent(tenantId, tenantId, toAuditActor(actor), exportWindowEndsAt, actor)
        ]);
        this.logger.log(`Tenant closing: ${tenantId}`, { tenantId, exportWindowEndsAt });
        return closureOf(updated);
    }

    // =========================================================
    // Lock / Unlock
    // =========================================================

    /**
     * Lock the current tenant (aware endpoint).
     */
    async lock(dto: LockTenantDto, user: IAuthenticatedUser): Promise<TenantResponse> {
        const tenantId = this.tenantContext.getTenantId()!;

        await this.assertPasswordConfirmed(user, tenantId, dto.password);

        return this.lockTenant(tenantId, dto.reason, dto.lockUntil ? new Date(dto.lockUntil) : null, user.userId);
    }

    /** Platform-admin lock of any tenant (no password: the platform role is checked live in Keto). */
    async lockAsAdmin(tenantId: string, reason: string, lockUntil: Date | null, actorId: string): Promise<TenantResponse> {
        const tenant = await this.findOneOrFail(tenantId);
        if (tenant.status === TenantStatus.CLOSED) {
            throw new BaseException('state_conflict', `Tenant ${tenantId} is closed`, HttpStatus.CONFLICT);
        }
        return this.lockTenant(tenantId, reason, lockUntil, actorId);
    }

    async unlockAsAdmin(tenantId: string, actorId: string): Promise<TenantResponse> {
        const tenant = await this.findOneOrFail(tenantId);
        if (tenant.status !== TenantStatus.LOCKED) {
            throw new BaseException('state_conflict', `Tenant ${tenantId} is not locked`, HttpStatus.CONFLICT);
        }
        return this.performUnlock(tenantId, actorId);
    }

    /** Unlocks every tenant whose `lock_until` has passed. Returns how many were unlocked. */
    async unlockExpired(now = new Date()): Promise<number> {
        const expired = await this.prisma.tenant.findMany({
            where: { status: TenantStatus.LOCKED, lockUntil: { lte: now } },
            select: { id: true },
            take: 100
        });
        for (const tenant of expired) {
            await this.performUnlock(tenant.id);
        }
        return expired.length;
    }

    private async lockTenant(tenantId: string, reason: string, lockUntil: Date | null, actorId: string): Promise<TenantResponse> {
        const updated = await this.applyChange(
            tenantId,
            { status: TenantStatus.LOCKED, lockedAt: new Date(), lockUntil, lockReason: reason },
            (row) => [TenantEvents.LOCKED, new TenantLockedEvent(tenantId, tenantId, reason, row.lockedAt!, lockUntil ?? undefined, actorId)]
        );
        this.logger.log(`Tenant locked: ${tenantId}`, { tenantId, reason, lockUntil });
        return tenantResponseMapper.toResponse(updated);
    }

    /**
     * Unlock the current tenant (aware endpoint).
     */
    async unlock(dto: UnlockTenantDto, user: IAuthenticatedUser): Promise<TenantResponse> {
        const tenantId = this.tenantContext.getTenantId()!;

        await this.assertPasswordConfirmed(user, tenantId, dto.password);

        return this.performUnlock(tenantId, user.userId);
    }

    /**
     * Re-confirm the acting user's own password through Ory Kratos before a
     * destructive tenant action (REFER-353). A valid session proves the user is
     * signed in; it does not prove the person at the keyboard is them.
     *
     * The JWT carries the application user id, not the Kratos identity id, so the
     * identity has to be resolved from `users.kratos_identity_id` first.
     */
    /** v5.3 Product Spec R-ACT-08: changing money configuration (here the payout schedule) asks for the password again. */
    private async assertMoneyChangeConfirmed(user: IAuthenticatedUser, tenantId: string, password: string | undefined): Promise<void> {
        if (!password) {
            throw new BaseException(
                'missing_required_field',
                'Changing the payout schedule asks for your password again',
                HttpStatus.BAD_REQUEST,
                'password'
            );
        }
        await this.assertPasswordConfirmed(user, tenantId, password);
    }

    private async assertPasswordConfirmed(user: IAuthenticatedUser, tenantId: string, password: string): Promise<void> {
        const record = await this.prisma.user.findFirst({
            where: { id: user.userId, tenantId, deletedAt: null },
            select: { kratosIdentityId: true }
        });

        if (!record?.kratosIdentityId) {
            throw new BaseException('authentication_error', 'Unable to confirm your identity for this action.', HttpStatus.UNAUTHORIZED);
        }

        const confirmed = await this.kratos.verifyPassword(record.kratosIdentityId, password);

        if (!confirmed) {
            this.logger.warn('Password confirmation failed for a destructive tenant action', { tenantId, userId: user.userId });
            throw new BaseException('authentication_error', 'Password confirmation failed.', HttpStatus.UNAUTHORIZED);
        }
    }

    /**
     * Auto-unlock called by the TenantUnlockProcessor (BullMQ job).
     */
    // =========================================================
    // Suspend / Unsuspend (admin)
    // =========================================================

    /**
     * Suspend a tenant by ID (admin action).
     */
    async suspend(id: string, reason: string): Promise<TenantResponse> {
        const tenant = await this.findOneOrFail(id);

        if (tenant.status === TenantStatus.SUSPENDED) {
            throw new BadRequestException(`Tenant ${id} is already suspended`);
        }

        const updated = await this.applyChange(id, { status: TenantStatus.SUSPENDED, suspendedAt: new Date() }, (row) => [
            TenantEvents.SUSPENDED,
            new TenantSuspendedEvent(id, id, reason, row.suspendedAt!)
        ]);

        this.logger.log(`Tenant suspended: ${id}`, { tenantId: id, reason });

        return tenantResponseMapper.toResponse(updated);
    }

    /**
     * Unsuspend a tenant by ID (admin action).
     */
    async unsuspend(id: string): Promise<TenantResponse> {
        const tenant = await this.findOneOrFail(id);

        if (tenant.status !== TenantStatus.SUSPENDED) {
            throw new BadRequestException(`Tenant ${id} is not suspended`);
        }

        const updated = await this.applyChange(id, { status: TenantStatus.ACTIVE, suspendedAt: null }, () => [
            TenantEvents.UNSUSPENDED,
            new TenantUnsuspendedEvent(id, id, this.dateService.nowMoment().toDate())
        ]);

        this.logger.log(`Tenant unsuspended: ${id}`, { tenantId: id });

        return tenantResponseMapper.toResponse(updated);
    }

    // =========================================================
    // Private helpers
    // =========================================================

    /**
     * A custom domain is accepted only when it can actually be served. Provisioning (ACM certificate and
     * CloudFront alias) is not built yet, so the feature is off unless FEATURE_CUSTOM_DOMAINS=true.
     */
    private assertCustomDomainsEnabled(): void {
        if (!this.config.get('app.customDomainsEnabled', { infer: true })) {
            throw new BaseException('state_conflict', 'Custom domains are not available yet', HttpStatus.CONFLICT, 'custom_domain');
        }
    }

    /**
     * Applies a tenant change and emits its event in one transaction: the published event is written to the
     * outbox before commit, so it exists exactly when the change does.
     */
    private async applyChange(
        tenantId: string,
        data: Prisma.TenantUpdateInput,
        toEvent: (updated: Tenant) => [string, BaseDomainEvent] | null
    ): Promise<Tenant> {
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.tenant.update({ where: { id: tenantId }, data });
            const event = toEvent(updated);
            if (event) {
                this.txEventEmitter.emitAfterCommit(event[0], event[1]);
            }
            return updated;
        });
    }

    private async performUnlock(tenantId: string, userId?: string): Promise<TenantResponse> {
        const updated = await this.applyChange(tenantId, { status: TenantStatus.ACTIVE, lockedAt: null, lockUntil: null, lockReason: null }, () => [
            TenantEvents.UNLOCKED,
            new TenantUnlockedEvent(tenantId, tenantId, userId ?? 'system', this.dateService.nowMoment().toDate(), userId)
        ]);

        this.logger.log(`Tenant unlocked: ${tenantId}`, { tenantId, unlockedBy: userId ?? 'system' });

        return tenantResponseMapper.toResponse(updated);
    }

    private generateSlug(name: string, fallback: string): string {
        const base = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 32);

        return base.length >= 3 ? base : fallback.toLowerCase().slice(0, 32);
    }
}

function closureOf(tenant: Tenant): TenantClosureResponse {
    return Object.assign(new TenantClosureResponse(), {
        tenantId: tenant.id,
        status: tenant.status,
        closingAt: tenant.closingAt,
        exportWindowEndsAt: tenant.exportWindowEndsAt
    });
}

function toTenantSettings(tenant: Tenant): TenantSettingsResponse {
    return Object.assign(new TenantSettingsResponse(), {
        billingCountry: tenant.billingCountry,
        legalAddress: (tenant.legalAddress as TenantSettingsResponse['legalAddress']) ?? null,
        vatId: tenant.vatId,
        retentionMonths: tenant.retentionMonths,
        websiteUrl: tenant.websiteUrl,
        brand: (tenant.brand as TenantSettingsResponse['brand']) ?? null,
        payoutSchedule: tenant.payoutSchedule as PayoutSchedule
    });
}

/** The JSON settings columns: cleared with SQL NULL, not a JSON null. */
const JSON_SETTINGS: ReadonlySet<string> = new Set(['legalAddress', 'brand']);

const RETENTION_MONTHS = { min: 6, max: 36 } as const;

function assertRetentionInRange(retentionMonths: number | undefined): void {
    if (retentionMonths !== undefined && (retentionMonths < RETENTION_MONTHS.min || retentionMonths > RETENTION_MONTHS.max)) {
        throw new BaseException(
            'retention_out_of_range',
            `retention_months must be between ${RETENTION_MONTHS.min} and ${RETENTION_MONTHS.max}`,
            HttpStatus.UNPROCESSABLE_ENTITY,
            'retention_months'
        );
    }
}

/** What the PATCH changes, field by field: absent means unchanged; the legal address compares by value. */
function settingsChanges(tenant: Tenant, dto: UpdateTenantSettingsDto): Record<string, { from: unknown; to: unknown }> {
    const wanted = {
        billingCountry: dto.billingCountry?.toUpperCase(),
        legalAddress:
            dto.legalAddress === undefined ? undefined : dto.legalAddress && { ...dto.legalAddress, country: dto.legalAddress.country.toUpperCase() },
        vatId: dto.vatId,
        retentionMonths: dto.retentionMonths,
        websiteUrl: dto.websiteUrl,
        brand: dto.brand === undefined ? undefined : dto.brand && { ...dto.brand },
        payoutSchedule: dto.payoutSchedule
    };
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [field, to] of Object.entries(wanted)) {
        const from = tenant[field as keyof typeof wanted] ?? null;
        if (to !== undefined && JSON.stringify(to) !== JSON.stringify(from)) {
            changes[field] = { from, to };
        }
    }
    return changes;
}
