import { Injectable } from '@nestjs/common';

import { RedisService } from '@common/redis/redis.service';

import { KetoService } from '../keto.service';
import {
    KETO_PLATFORM_ADMIN_RELATION,
    KETO_PLATFORM_NAMESPACE,
    KETO_PLATFORM_OBJECT,
    KETO_SERVICE_CALL_RELATION,
    KETO_SERVICES_NAMESPACE,
    ServiceCapability,
    serviceSubject,
    userSubject
} from './keto-tuples';
import { ALL_PERMISSIONS, LIVE_CHECK_PERMISSIONS, Permission, splitPermission } from './permission-catalog';

/**
 * DB Model §3 Redis: `keto:decision:*`, 30–60 s — short enough that a role change lands within a minute. Never
 * consulted for a live-checked permission (DB §3, API §2 "Enforcement split", US1.3.2 AC2).
 */
const DECISION_TTL_SECONDS = 45;

/**
 * Keto-backed authorization decisions with the short-lived decision cache the DB model specifies.
 * Keto stays the source of truth; the cache only bounds how often we ask it.
 */
@Injectable()
export class AuthorizationService {
    constructor(
        private readonly keto: KetoService,
        private readonly redis: RedisService
    ) {}

    /**
     * Check a tenant-scoped permission for a user (object = the tenant). A live-checked permission always asks Keto, so
     * it is refused as soon as its tuple is removed; any other may be answered from the decision cache.
     */
    async userHas(userId: string, tenantId: string, permission: Permission): Promise<boolean> {
        const { namespace, relation } = splitPermission(permission);
        if (LIVE_CHECK_PERMISSIONS.has(permission)) {
            return this.keto.check(namespace, tenantId, relation, userSubject(userId));
        }
        return this.decide(namespace, tenantId, relation, userSubject(userId), tenantId);
    }

    /**
     * `platform:referralai#admin@staff:{kratos identity id}` (E1 D17). Staff are not tenant users, so the subject is their
     * identity, never a `user:` ULID: no tenant tuple can ever stand for a Super Admin.
     */
    async isPlatformAdmin(staffIdentityId: string): Promise<boolean> {
        return this.decide(KETO_PLATFORM_NAMESPACE, KETO_PLATFORM_OBJECT, KETO_PLATFORM_ADMIN_RELATION, `staff:${staffIdentityId}`);
    }

    async serviceHas(clientId: string, capability: ServiceCapability): Promise<boolean> {
        return this.decide(KETO_SERVICES_NAMESPACE, capability, KETO_SERVICE_CALL_RELATION, serviceSubject(clientId));
    }

    /**
     * A narrow service relation on one tenant (API Contract §2 "payouts:tenant_acme#confirm@service:payout-worker"):
     * the service may perform this permission for this tenant only. Always live.
     */
    async serviceHasPermission(clientId: string, tenantId: string, permission: Permission): Promise<boolean> {
        const { namespace, relation } = splitPermission(permission);
        return this.keto.check(namespace, tenantId, relation, serviceSubject(clientId));
    }

    /**
     * The `perms` snapshot for the internal JWT (API §2): every catalog permission the user holds in
     * their tenant. Checks run in parallel; the snapshot ones share the decision cache, the live ones ask Keto.
     */
    async resolvePermissions(userId: string, tenantId: string): Promise<Permission[]> {
        const decisions = await Promise.all(
            ALL_PERMISSIONS.map(async (permission) => [permission, await this.userHas(userId, tenantId, permission)] as const)
        );
        return decisions.filter(([, allowed]) => allowed).map(([permission]) => permission);
    }

    /**
     * A decision about a tenant's object is cached under the tenant (DB Model v5.2 §3
     * `tenant:{tenant_id}:keto:decision:…`, US1.3.7 AC3); the platform and service-capability decisions are not tenant
     * data and stay global.
     */
    private async decide(namespace: string, object: string, relation: string, subject: string, tenantId?: string): Promise<boolean> {
        const decision = `keto:decision:${subject}:${relation}:${namespace}`;
        const key = tenantId ? `${tenantId}:${decision}` : `${decision}:${object}`;
        // The cache is best effort (US1.2.4 AC3): with Redis down every decision goes to Keto, never to a refusal.
        const cached = await this.redis.get<string>(key, { tenantScoped: false, serialize: false }).catch(() => undefined);
        if (cached !== undefined) {
            return cached === 'allow';
        }
        const allowed = await this.keto.check(namespace, object, relation, subject);
        await this.redis
            .set(key, allowed ? 'allow' : 'deny', { tenantScoped: false, serialize: false, ttl: DECISION_TTL_SECONDS })
            .catch(() => undefined);
        return allowed;
    }
}
