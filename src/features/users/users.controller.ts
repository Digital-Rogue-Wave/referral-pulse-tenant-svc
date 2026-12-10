import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiOkResponse, ApiOperation } from '@nestjs/swagger';

import { AllowNoTenant } from '@common/auth/allow-no-tenant.decorator';
import { CurrentUser } from '@common/auth/current-user.decorator';
import type { IAuthenticatedUser } from '@app/types';
import { RequirePermission } from '@common/auth/require-permission.decorator';
import { AllowTrialLockedTenant } from '@common/auth/tenant-access.guard';
import { CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';

import { AddUserDto, UpdateUserRoleDto, UserResponse } from '@domains/user';

import { UsersService, UserMeResponse } from './users.service';

/**
 * Platform users (operators) — tenant membership + role per referralai_api_contract.
 * Replaces the former /team-members surface; users/roles/user_roles is the system of record.
 */
@ApiTags('Users')
@ApiBearerAuth()
@Controller({ path: 'users', version: '1' })
export class UsersController {
    constructor(private readonly usersService: UsersService) {}

    /** v5.2 API §3.17: any JWT — a token with no tenant (invitee, removed or disabled member) gets its email only. */
    @AllowNoTenant()
    @AllowTrialLockedTenant()
    @Get('me')
    @ApiOperation({ summary: 'The caller: id, email, role, perms snapshot and tenant' })
    @ApiOkResponse({ description: 'The authenticated user profile' })
    async getMe(@CurrentUser() user: IAuthenticatedUser): Promise<UserMeResponse> {
        return this.usersService.getMe(user);
    }

    @ApiBody({ type: AddUserDto })
    @ApiCreatedResponse({ description: 'User added to the tenant', type: UserResponse })
    @RequirePermission('users:manage')
    @HttpCode(HttpStatus.CREATED)
    @Post()
    async add(@Body() dto: AddUserDto, @CurrentUser() user: IAuthenticatedUser): Promise<UserResponse> {
        return this.usersService.addUser(user, dto);
    }

    @ApiOkResponse({ description: 'A page of platform users, newest first', type: CursorPage })
    @RequirePermission('users:read')
    @HttpCode(HttpStatus.OK)
    @Get()
    async findAll(@Query() query: ListQueryDto): Promise<CursorPage<UserResponse>> {
        return this.usersService.findAll(query);
    }

    @ApiOkResponse({ description: 'User details', type: UserResponse })
    @RequirePermission('users:read')
    @HttpCode(HttpStatus.OK)
    @Get(':id')
    async findOne(@Param('id') id: string): Promise<UserResponse> {
        return this.usersService.findById(id);
    }

    @ApiBody({ type: UpdateUserRoleDto })
    @ApiOkResponse({ description: 'User role updated', type: UserResponse })
    @RequirePermission('users:manage')
    @HttpCode(HttpStatus.OK)
    @Put(':id/roles')
    async updateRole(@Param('id') id: string, @Body() dto: UpdateUserRoleDto, @CurrentUser() user: IAuthenticatedUser): Promise<UserResponse> {
        return this.usersService.updateRole(user, id, dto);
    }

    @ApiOperation({ summary: 'Disable a member, reversibly: no sign-in to the tenant until enabled (the last Owner cannot be: 409 last_owner)' })
    @ApiOkResponse({ description: 'The member, now disabled', type: UserResponse })
    @RequirePermission('users:manage')
    @HttpCode(HttpStatus.OK)
    @Post(':id/disable')
    async disable(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<UserResponse> {
        return this.usersService.disable(user, id);
    }

    @ApiOperation({ summary: 'Enable a disabled member: their role applies again' })
    @ApiOkResponse({ description: 'The member, active again', type: UserResponse })
    @RequirePermission('users:manage')
    @HttpCode(HttpStatus.OK)
    @Post(':id/enable')
    async enable(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<UserResponse> {
        return this.usersService.enable(user, id);
    }

    /** v5.3 API §3.17: a disable, not a removal — the row is kept for the audit trail. */
    @ApiOperation({ summary: 'Disable a member (sessions revoked, the row kept); the last Owner cannot be: 409 last_owner' })
    @ApiOkResponse({ description: 'User disabled' })
    @RequirePermission('users:manage')
    @HttpCode(HttpStatus.NO_CONTENT)
    @Delete(':id')
    async remove(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<void> {
        await this.usersService.disable(user, id);
    }
}
