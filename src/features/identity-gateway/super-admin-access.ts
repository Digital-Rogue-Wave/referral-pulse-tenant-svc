/**
 * Super Admin access to a tenant (v5.5 API §2 "Platform access token", Product Spec R-ACT-02): production support with
 * permanent full access, through the ordinary tenant endpoints with a token minted for that one tenant — no break-glass
 * request or approval. Every such call is written to the tenant's audit trail as `actor = super_admin:{id}`.
 */

/** The tenant token outlives its request by a minute at most, so every call goes back through the gateway and is audited. */
export const SUPER_ADMIN_TOKEN_TTL_SECONDS = 60;

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** v5.3 DB Model `audit_log.action`: `super_admin.read` / `super_admin.write` for every Super Admin access. */
export function superAdminAuditAction(method: string | undefined): 'super_admin.read' | 'super_admin.write' {
    return READ_METHODS.has((method ?? '').toUpperCase()) ? 'super_admin.read' : 'super_admin.write';
}
