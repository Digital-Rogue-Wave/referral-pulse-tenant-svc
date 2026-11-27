-- US1.2.4 / v5.2 DB Model §3 `sessions`: the active dashboard session index (Ory Kratos authoritative; a fast local
-- lookup and revocation list), mirrored to Redis `tenant:{tenant_id}:session:{token_hash}`. Supersedes NOTE.md T-4.
-- One row per exchanged Hydra access token, written only by the token exchange; removal, disable and tenant closure set
-- revoked_at. token_hash is unique (the spec's idx_sessions_token) so the exchange can upsert by it.

CREATE TABLE "sessions" (
    "id" VARCHAR(26) NOT NULL,
    "user_id" VARCHAR(26) NOT NULL,
    "tenant_id" VARCHAR(26) NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "ip_hash" CHAR(64),
    "user_agent" TEXT,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "idx_sessions_token" ON "sessions"("token_hash");
CREATE INDEX "idx_sessions_expiry" ON "sessions"("expires_at");
CREATE INDEX "idx_sessions_user" ON "sessions"("user_id");
CREATE INDEX "idx_sessions_tenant" ON "sessions"("tenant_id");

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security as on every tenant table (20261120120000_row_level_security). The exchange writes and reads
-- through the privileged role: a token is what tells it the tenant.
ALTER TABLE "sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sessions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "sessions"
    USING (tenant_id = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
