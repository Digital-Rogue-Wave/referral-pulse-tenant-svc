import { HttpStatus } from '@nestjs/common';

import { ROLE_RANK } from '@common/auth/authz/permission-catalog';
import { RoleEnum } from '@common/enums/role.enum';
import { BaseException } from '@common/exceptions/base.exceptions';

/**
 * Who may give or take which role (v5.2 R-ACT-01, API §3.17 `PUT /v1/users/{id}/roles`).
 *
 * - Nobody grants a role above their own; so only an Owner grants Owner, and a tenant may have several Owners.
 * - Nobody changes or removes a member ranked at or above themselves, except an Owner, who outranks everyone.
 * - Nobody changes or removes their own membership — except an Owner changing their own role (stepping down), which
 *   the caller allows only while another Owner remains (the last Owner cannot be demoted: 409).
 */
export const RoleGrantPolicy = {
    assertCanGrant(actorRole: RoleEnum, grantedRole: RoleEnum): void {
        if (ROLE_RANK[grantedRole] > ROLE_RANK[actorRole]) {
            throw denied(`A ${actorRole} cannot grant the ${grantedRole} role`);
        }
    },

    assertCanManage(
        actorRole: RoleEnum,
        actorUserId: string,
        target: { id: string; role: RoleEnum },
        options: { ownRoleChange?: boolean } = {}
    ): void {
        if (target.id === actorUserId) {
            if (options.ownRoleChange && actorRole === RoleEnum.OWNER) {
                return;
            }
            throw denied('You cannot change or remove your own membership');
        }
        if (actorRole !== RoleEnum.OWNER && ROLE_RANK[target.role] >= ROLE_RANK[actorRole]) {
            throw denied(`A ${actorRole} cannot manage a ${target.role}`);
        }
    }
};

function denied(message: string): BaseException {
    return new BaseException('insufficient_permissions', message, HttpStatus.FORBIDDEN);
}
