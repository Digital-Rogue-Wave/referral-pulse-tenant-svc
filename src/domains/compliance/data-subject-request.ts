import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate, IsEmail, IsEnum, IsNotEmptyObject, IsOptional, IsString, Length, MaxLength, ValidateNested } from 'class-validator';

import { BaseDomainEvent } from '@domains/common/events';

/** v5.7 API §3.15 — a data-subject request (Product R-CPL-02): access, erasure or portability. */
export enum DataSubjectRequestType {
    ACCESS = 'access',
    ERASURE = 'erasure',
    PORTABILITY = 'portability'
}

export enum DataSubjectRequestStatus {
    IN_PROGRESS = 'in_progress',
    COMPLETED = 'completed',
    /** The deadline passed with a service still unanswered. */
    FAILED = 'failed'
}

export enum ReceiptStatus {
    /** Never stored: a service without a receipt reads as pending. */
    PENDING = 'pending',
    COMPLETED = 'completed',
    NO_DATA_FOUND = 'no_data_found',
    FAILED = 'failed'
}

export const RECEIPT_STORES = ['postgres', 'clickhouse', 'redis', 's3', 'temporal', 'dlq_archive'] as const;
export type ReceiptStore = (typeof RECEIPT_STORES)[number];
export const ERASURE_TECHNIQUES = ['anonymise', 'mutation', 'crypto_shred', 'delete'] as const;
export type ErasureTechnique = (typeof ERASURE_TECHNIQUES)[number];

/** API §3.15: the signed URL of an access or portability export is valid 7 days. */
export const EXPORT_VALID_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * What a subject is matched on, in every service (DB `subject_keys`). The keys are snake_case because the object is
 * stored, published and sent to the other services as it is.
 */
export interface SubjectKeys {
    /** The form every service stores: HMAC-SHA-256 of the lower-cased address under the tenant's key (Architecture §8). */
    email_hashes?: string[];
    external_ids?: string[];
    participant_ids?: string[];
    invitee_ids?: string[];
    visitor_ids?: string[];
}

/** One calendar month after the person asked, on the last day of the month when it is shorter. */
export function deadlineOf(requestedAt: Date): Date {
    const deadline = new Date(requestedAt);
    deadline.setUTCMonth(deadline.getUTCMonth() + 1);
    if (deadline.getUTCDate() !== requestedAt.getUTCDate()) {
        deadline.setUTCDate(0);
    }
    return deadline;
}

export const exportExpiresAt = (completedAt: Date): Date => new Date(completedAt.getTime() + EXPORT_VALID_DAYS * DAY_MS);

// ── Rows ────────────────────────────────────────────────────────────────────

export interface DataSubjectReceiptProps {
    service: string;
    store: string;
    status: string;
    technique: string | null;
    recordsAffected: number | null;
    exportRef: string | null;
    details: unknown;
    retainedUnderObligation: boolean;
    completedAt: Date;
}

export interface DataSubjectRequestProps {
    id: string;
    tenantId: string;
    type: string;
    subjectKeys: unknown;
    status: string;
    requestedAt: Date;
    deadline: Date;
    submittedBy: string;
    clientReference: string | null;
    exportRef: string | null;
    completedAt: Date | null;
    receipts?: DataSubjectReceiptProps[];
}

// ── Request ─────────────────────────────────────────────────────────────────

export class DataSubjectDto {
    @ApiPropertyOptional({ nullable: true, description: 'Hashed on arrival; never stored or logged in the clear' })
    @IsOptional()
    @IsEmail()
    email?: string | null;

    @ApiPropertyOptional({ nullable: true, description: 'The client’s own identifier for the person' })
    @IsOptional()
    @IsString()
    @Length(1, 255)
    externalId?: string | null;

    @ApiPropertyOptional({ nullable: true })
    @IsOptional()
    @IsString()
    @Length(26, 26)
    participantId?: string | null;
}

export class CreateDataSubjectRequestDto {
    @ApiProperty({ enum: DataSubjectRequestType })
    @IsEnum(DataSubjectRequestType)
    type!: DataSubjectRequestType;

    @ApiProperty({ type: DataSubjectDto, description: 'At least one key' })
    @IsNotEmptyObject({ nullable: false })
    @ValidateNested()
    @Type(() => DataSubjectDto)
    subject!: DataSubjectDto;

    @ApiPropertyOptional({ description: 'When the person asked the client; now when omitted. The deadline is one month later' })
    @IsOptional()
    @Type(() => Date)
    @IsDate()
    requestedAt?: Date;

    @ApiPropertyOptional({ description: 'The client’s own reference', example: 'ticket-4471' })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    reference?: string;
}

// ── Response ────────────────────────────────────────────────────────────────

export class DataSubjectReceiptResponse {
    @ApiProperty({ example: 'reward' })
    service!: string;

    @ApiProperty({ enum: RECEIPT_STORES })
    store!: string;

    @ApiProperty({ enum: ReceiptStatus })
    status!: string;

    @ApiPropertyOptional({ nullable: true, enum: ERASURE_TECHNIQUES })
    technique!: string | null;

    @ApiPropertyOptional({ nullable: true, type: Number })
    recordsAffected!: number | null;

    @ApiProperty({ type: [String], description: 'What the service kept and on which basis; the subject must be told' })
    retained!: string[];

    @ApiPropertyOptional({ nullable: true, type: Date })
    completedAt!: Date | null;
}

export class DataSubjectRequestResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty({ enum: DataSubjectRequestType })
    type!: string;

    @ApiProperty({ enum: DataSubjectRequestStatus })
    status!: string;

    @ApiProperty()
    requestedAt!: Date;

    @ApiProperty({ description: 'One month after the person asked' })
    deadline!: Date;

    @ApiPropertyOptional({ nullable: true, type: String })
    reference!: string | null;

    @ApiProperty({ type: [DataSubjectReceiptResponse], description: 'One per service and store' })
    receipts!: DataSubjectReceiptResponse[];

    @ApiPropertyOptional({ nullable: true, type: String, description: 'Access and portability: signed URL of the JSON export, valid 7 days' })
    exportUrl!: string | null;

    @ApiPropertyOptional({ nullable: true, type: Date })
    completedAt!: Date | null;
}

const retainedOf = (details: unknown): string[] => {
    const retained = (details as { retained?: unknown } | null)?.retained;
    return Array.isArray(retained) ? retained.map(String) : typeof retained === 'string' && retained ? [retained] : [];
};

/** The receipts on file, then one `pending` line for each expected store that has not answered. */
export function toDataSubjectRequestResponse(
    row: DataSubjectRequestProps,
    expected: ReadonlyArray<{ service: string; store: ReceiptStore }>,
    exportUrl: string | null
): DataSubjectRequestResponse {
    const answered = (row.receipts ?? []).map((receipt) => ({
        service: receipt.service,
        store: receipt.store,
        status: receipt.status,
        technique: receipt.technique,
        recordsAffected: receipt.recordsAffected,
        retained: retainedOf(receipt.details),
        completedAt: receipt.completedAt
    }));
    const pending =
        row.status === (DataSubjectRequestStatus.IN_PROGRESS as string)
            ? expected
                  .filter(({ service, store }) => !answered.some((receipt) => receipt.service === service && receipt.store === store))
                  .map(({ service, store }) => ({
                      service,
                      store,
                      status: ReceiptStatus.PENDING,
                      technique: null,
                      recordsAffected: null,
                      retained: [],
                      completedAt: null
                  }))
            : [];
    return {
        id: row.id,
        type: row.type,
        status: row.status,
        requestedAt: row.requestedAt,
        deadline: row.deadline,
        reference: row.clientReference,
        receipts: [...answered, ...pending],
        exportUrl,
        completedAt: row.completedAt
    };
}

// ── Events (v5.7 Event Model §5.11) ─────────────────────────────────────────

export const DATA_SUBJECT_REQUESTED = 'data_subject_request.requested';

export class DataSubjectRequestedEvent extends BaseDomainEvent {
    readonly eventType = DATA_SUBJECT_REQUESTED;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: { type: string; subjectKeys: SubjectKeys; requestedAt: Date; deadline: Date; submittedBy: string },
        public readonly userId?: string
    ) {
        super();
    }
}

/** One receipt as it travels on the bus. */
export interface ReceiptFacts {
    service: string;
    store: string;
    status: string;
    technique: string | null;
    records_affected: number | null;
    completed_at: string;
    export_ref: string | null;
}

/** `erasure.receipt`, `access.receipt`, `portability.receipt`: one per service and store. */
export class DataSubjectReceiptEvent extends BaseDomainEvent {
    readonly eventType: `${DataSubjectRequestType}.receipt`;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        type: DataSubjectRequestType,
        public readonly receipt: ReceiptFacts
    ) {
        super();
        this.eventType = `${type}.receipt`;
    }
}

/** `erasure.completed`, `access.completed`, `portability.completed`: every receipt is in. */
export class DataSubjectCompletedEvent extends BaseDomainEvent {
    readonly eventType: `${DataSubjectRequestType}.completed`;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        type: DataSubjectRequestType,
        public readonly payload: { receipts: ReceiptFacts[]; completedAt: Date; exportUrl: string | null }
    ) {
        super();
        this.eventType = `${type}.completed`;
    }
}
