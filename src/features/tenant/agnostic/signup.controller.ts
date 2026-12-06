import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiAcceptedResponse, ApiOperation, ApiTags, ApiTooManyRequestsResponse } from '@nestjs/swagger';
import type { Request } from 'express';

import { Public } from '@common/auth/public.decorator';
import { SignupDto } from '@domains/tenant';

import { SignupService } from '../signup.service';

/** v5.3 API §2 `POST /v1/signup` — public, rate-limited, always 202. */
@ApiTags('Public - Signup')
@Controller({ path: 'signup', version: '1' })
export class SignupController {
    constructor(private readonly signupService: SignupService) {}

    @Public()
    @Post()
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({ summary: 'Create the account: tenant on a 14-day trial, its Owner, and the Kratos registration (email verification)' })
    @ApiAcceptedResponse({ description: 'Always the same answer, whether or not the address already has an account' })
    @ApiTooManyRequestsResponse({ description: 'Too many sign-up attempts from this address or client' })
    async signup(@Body() dto: SignupDto, @Req() request: Request): Promise<void> {
        await this.signupService.signup(dto, clientIpOf(request));
    }
}

/** Traefik replaces any client-sent X-Forwarded-For, so its first entry is the caller. */
function clientIpOf(request: Request): string {
    const forwarded = request.headers['x-forwarded-for'];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
    return first || request.ip || 'unknown';
}
