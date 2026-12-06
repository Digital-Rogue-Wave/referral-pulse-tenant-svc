/**
 * Super Admin access to a tenant (v5.3 API §3.17 "Platform endpoints", Product Spec R-ACT-02): production support
 * with permanent full access, through the ordinary tenant endpoints with a platform token — no break-glass request,
 * approval or expiry (#112). Every such call is written to the tenant's audit trail as `actor = super_admin:{id}`.
 */

/** The header the platform console sends to act on one tenant through the gateway's token exchange. */
export const SUPER_ADMIN_TENANT_HEADER = 'x-refrev-tenant';

/** The tenant token outlives its request by a minute at most, so every call goes back through the gateway and is audited. */
export const SUPER_ADMIN_TOKEN_TTL_SECONDS = 60;

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** v5.3 DB Model `audit_log.action`: `super_admin.read` / `super_admin.write` for every Super Admin access. */
export function superAdminAuditAction(method: string | undefined): 'super_admin.read' | 'super_admin.write' {
    return READ_METHODS.has((method ?? '').toUpperCase()) ? 'super_admin.read' : 'super_admin.write';
}
