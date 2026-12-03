import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, MaxLength, MinLength } from 'class-validator';

/**
 * `POST /v1/admin/break-glass` (E1 D17; v5.2 Architecture §2.1): a Super Admin asks for time-boxed read access to one
 * tenant. A second Super Admin approves it before it can be used.
 */
export class OpenBreakGlassDto {
    @ApiProperty({ description: 'The tenant whose data is needed' })
    @IsString()
    @Length(1, 26)
    tenantId!: string;

    @ApiProperty({ description: 'Why the access is needed — kept on every audit row of the window', minLength: 10, maxLength: 500 })
    @IsString()
    @MinLength(10)
    @MaxLength(500)
    reason!: string;
}

/** A request waiting for a second Super Admin; it gives no access yet. */
export class BreakGlassRequestResponse {
    @ApiProperty()
    requestId!: string;

    @ApiProperty()
    tenantId!: string;

    @ApiProperty()
    reason!: string;

    @ApiProperty({ enum: ['pending'] })
    status!: 'pending';

    @ApiProperty()
    requestedAt!: string;

    @ApiProperty({ description: 'When the request lapses if nobody approves it' })
    lapsesAt!: string;
}

/** The window an approval opens, for the Super Admin who asked. */
export class BreakGlassResponse {
    @ApiProperty()
    requestId!: string;

    @ApiProperty()
    tenantId!: string;

    @ApiProperty()
    reason!: string;

    @ApiProperty({ description: 'The Super Admin who may use the window: the one who asked' })
    requestedBy!: string;

    @ApiProperty({ description: 'The second Super Admin, who approved it' })
    approvedBy!: string;

    @ApiProperty()
    openedAt!: string;

    @ApiProperty({ description: 'When access ends on its own' })
    expiresAt!: string;
}

/** A request, as kept in Redis until it is approved or lapses. */
export interface BreakGlassRequest {
    requestId: string;
    requesterIdentityId: string;
    tenantId: string;
    reason: string;
    requestedAt: string;
    lapsesAt: string;
}

/** An open window, as kept in Redis until it expires. */
export interface BreakGlassGrant {
    grantId: string;
    staffIdentityId: string;
    tenantId: string;
    reason: string;
    openedAt: string;
    expiresAt: string;
}

/** The header the platform console sends to act inside an open window, through the gateway's token exchange. */
export const BREAK_GLASS_TENANT_HEADER = 'x-break-glass-tenant';
