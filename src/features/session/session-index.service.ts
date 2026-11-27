import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma-gen/generated/client';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';

/** v5.2 DB Model §3 Redis `tenant:{tenant_id}:session:{token_hash}`: `{user_id, exp, roles}`, until the session ends. */
interface SessionMirror {
    user_id: string;
    exp: number;
    roles: string[];
}

export interface OpenedSession {
    tokenHash: string;
    userId: string;
    tenantId: string;
    role: string;
    expiresAt: Date;
}

/**
 * The dashboard session index (v5.2 DB Model §3 `sessions`, US1.2.4): one row per exchanged Hydra access token, mirrored
 * to Redis for sub-ms validation. Postgres is the durable copy and the revocation list; Redis answers "still open?" on
 * every cached exchange, and its mirror is deleted the moment a session is revoked. Every Redis call is best effort: a
 * Redis outage falls back to the table, never to a refusal.
 */
@Injectable()
export class SessionIndexService {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly redis: RedisService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(SessionIndexService.name);
    }

    /**
     * Records the session of a token being exchanged, or finds it. Answers `revoked` for a session revoked earlier (its
     * token must not be exchanged again); otherwise the session is live and mirrored.
     */
    async open(session: OpenedSession): Promise<'live' | 'revoked'> {
        const existing = await this.prisma.session.findUnique({ where: { tokenHash: session.tokenHash }, select: { revokedAt: true } });
        if (existing?.revokedAt) {
            return 'revoked';
        }
        if (!existing) {
            await this.create(session);
        }
        await this.mirror(session);
        return 'live';
    }

    /** Whether this token's session was revoked: its holder was removed or disabled after signing in. */
    async wasRevoked(tokenHash: string): Promise<boolean> {
        const session = await this.prisma.session.findUnique({ where: { tokenHash }, select: { revokedAt: true } });
        return Boolean(session?.revokedAt);
    }

    /** Whether Redis still mirrors this session. False when the mirror was dropped (revoked, refreshed) or Redis fails. */
    async isMirrored(tenantId: string, tokenHash: string): Promise<boolean> {
        try {
            return (await this.redis.get(this.key(tenantId, tokenHash), { tenantScoped: false })) !== undefined;
        } catch (error) {
            this.logger.warn('Session mirror unreadable; falling back to the sessions table', { reason: this.reasonOf(error) });
            return false;
        }
    }

    /** Ends every session of a member (removal, disable): revoked in the table, gone from Redis. */
    async revokeUser(userId: string): Promise<number> {
        return this.revoke({ userId });
    }

    /** Ends every session of a tenant (deletion, closure). */
    async revokeTenant(tenantId: string): Promise<number> {
        return this.revoke({ tenantId });
    }

    /** Sessions past their expiry carry nothing left to revoke (`idx_sessions_expiry`). */
    async purgeExpired(): Promise<number> {
        const purged = await this.prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
        return purged.count;
    }

    private async revoke(where: { userId: string } | { tenantId: string }): Promise<number> {
        const live = await this.prisma.session.findMany({
            where: { ...where, revokedAt: null, expiresAt: { gt: new Date() } },
            select: { tenantId: true, tokenHash: true }
        });
        await this.prisma.session.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: new Date() } });
        await Promise.all(live.map((session) => this.unmirror(session.tenantId, session.tokenHash)));
        return live.length;
    }

    private async create(session: OpenedSession): Promise<void> {
        try {
            await this.prisma.session.create({
                data: { userId: session.userId, tenantId: session.tenantId, tokenHash: session.tokenHash, expiresAt: session.expiresAt }
            });
        } catch (error) {
            // Two first requests with the same token race: the other one recorded it.
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
                throw error;
            }
        }
    }

    private async mirror(session: OpenedSession): Promise<void> {
        const ttl = Math.floor((session.expiresAt.getTime() - Date.now()) / 1000);
        if (ttl <= 0) {
            return;
        }
        const value: SessionMirror = { user_id: session.userId, exp: Math.floor(session.expiresAt.getTime() / 1000), roles: [session.role] };
        try {
            await this.redis.set(this.key(session.tenantId, session.tokenHash), value, { tenantScoped: false, ttl });
        } catch (error) {
            this.logger.warn('Could not mirror the session to Redis', { reason: this.reasonOf(error) });
        }
    }

    private async unmirror(tenantId: string, tokenHash: string): Promise<void> {
        try {
            await this.redis.del(this.key(tenantId, tokenHash), false);
        } catch (error) {
            this.logger.warn('Could not drop a revoked session from Redis; its cached exchange expires with its token', {
                reason: this.reasonOf(error)
            });
        }
    }

    /** `{prefix}{tenant_id}:session:{token_hash}` — the same shape a tenant-scoped key has, built without a request tenant. */
    private key(tenantId: string, tokenHash: string): string {
        return `${tenantId}:session:${tokenHash}`;
    }

    private reasonOf(error: unknown): string {
        return error instanceof Error ? error.message : 'unknown';
    }
}
