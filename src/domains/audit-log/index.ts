import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, Length } from 'class-validator';

import { ListQueryDto } from '@common/http-contract/cursor-page';

export * from './audit-logged.event';

export interface AuditLogProps {
    id: string;
    tenantId: string;
    actor: string;
    action: string;
    targetType: string | null;
    targetId: string | null;
    reason: string | null;
    requestId: string | null;
    ipHash: string | null;
    before: unknown;
    after: unknown;
    occurredAt: Date;
}

/** `GET /v1/audit-log` filters, on top of the cursor (API Contract §1). */
export class AuditLogQueryDto extends ListQueryDto {
    @ApiPropertyOptional({ example: 'api_key.revoked' })
    @IsOptional()
    @IsString()
    @Length(1, 100)
    action?: string;

    @ApiPropertyOptional({ example: 'api_key' })
    @IsOptional()
    @IsString()
    @Length(1, 50)
    targetType?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @Length(1, 64)
    targetId?: string;

    @ApiPropertyOptional({
        description: 'Who acted (DB Model v5.2 §3): `user:{id}`, `service:{name}` or `super_admin:{id}`',
        example: 'user:01JWNER0000000000000000OW'
    })
    @IsOptional()
    @IsString()
    @Length(1, 80)
    actor?: string;

    /** v5.3 API §3.17 `from`: entries at or after this time. */
    @ApiPropertyOptional({ format: 'date-time' })
    @IsOptional()
    @IsDateString()
    from?: string;

    /** v5.3 API §3.17 `to`: entries before this time. */
    @ApiPropertyOptional({ format: 'date-time' })
    @IsOptional()
    @IsDateString()
    to?: string;
}

/** One operator action. The client IP is kept only as a hash and is not returned. */
export class AuditLogResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    actor!: string;

    @ApiProperty({ example: 'user.role_changed' })
    action!: string;

    @ApiPropertyOptional({ nullable: true, type: String })
    targetType!: string | null;

    @ApiPropertyOptional({ nullable: true, type: String })
    targetId!: string | null;

    @ApiPropertyOptional({ nullable: true, type: String })
    reason!: string | null;

    @ApiPropertyOptional({ nullable: true, type: String })
    requestId!: string | null;

    @ApiPropertyOptional({ nullable: true, type: Object })
    before!: unknown;

    @ApiPropertyOptional({ nullable: true, type: Object })
    after!: unknown;

    @ApiProperty()
    occurredAt!: Date;
}

export const toAuditLogResponse = (row: AuditLogProps): AuditLogResponse => ({
    id: row.id,
    actor: row.actor,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    reason: row.reason,
    requestId: row.requestId,
    before: row.before ?? null,
    after: row.after ?? null,
    occurredAt: row.occurredAt
});
