-- v5.7 DB Model §3 consent_records: one append-only row per purpose. It keeps the purposes `consents` has no place for, a
-- participant's acknowledgement of the lawful-contact notice (R-PRT-02) and the consent line of a claim (R-SDK-10).
CREATE TABLE "consent_records" (
    "id" VARCHAR(26) NOT NULL,
    "tenant_id" VARCHAR(26) NOT NULL,
    "subject_key_type" TEXT NOT NULL,
    "subject_key" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "notice_version" TEXT,
    "evidence_event_id" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "consent_records_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "consent_records_subject_key_type_check" CHECK ("subject_key_type" IN ('email_hash', 'external_id', 'participant_id', 'invitee_id')),
    CONSTRAINT "consent_records_purpose_check" CHECK ("purpose" IN ('tracking', 'marketing', 'program_terms', 'offer_claim')),
    CONSTRAINT "consent_records_state_check" CHECK ("state" IN ('granted', 'denied', 'withdrawn', 'pending')),
    CONSTRAINT "consent_records_source_check" CHECK ("source" IN ('cmp_banner', 'signup_form', 'api', 'widget', 'inherited', 'unsubscribe_link'))
);

CREATE INDEX "idx_consent_records_subject" ON "consent_records"("tenant_id", "subject_key", "purpose", "recorded_at" DESC);
-- The bus redelivers: one signal is one row.
CREATE UNIQUE INDEX "consent_records_tenant_id_evidence_event_id_purpose_key" ON "consent_records"("tenant_id", "evidence_event_id", "purpose");

ALTER TABLE "consent_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "consent_records" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "consent_records"
    USING (tenant_id = current_setting('app.tenant_id', true)) WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
