@users-and-roles
Feature: The Owner invites, lists and removes users; any JWT reads /users/me (US1.2.3)
  As an Owner
  I can invite a user by email with a role (POST /v1/users/invite), list users, read my own identity
  (GET /v1/users/me) and remove a user (DELETE /v1/users/{id}: v5.3 disables, sessions revoked, the row kept)

  Requests go through the real controllers, guards, services and database; Keto and Kratos are stood in for (nock).
  The invitee joins with the token the invitation email carries.

  Background:
    Given the application is running

@us-1.2.3
@ac-us-1.2.3-1
  Scenario: Invite and remove need users:manage checked live, the list needs users:read, and /users/me answers any JWT
    Given a Campaign Manager of tenant "default-tenant" whose token claims users:manage, which Keto refuses
    When that member invites "us123-refused@acme.com" as "viewer"
    Then the response status should be 403
    When that member removes the tenant's Owner
    Then the response status should be 403
    When that member lists the tenant's users
    Then the response status should be 403
    When the Owner of tenant "default-tenant" lists the tenant's users
    Then the response status should be 200
    When the Owner of tenant "default-tenant" reads /users/me
    Then /users/me answers the Owner's id, email, role "owner", perms and the tenant
    When an invitee with no tenant reads /users/me
    Then /users/me answers the invitee's email, with no id, role, perms or tenant

@us-1.2.3
@ac-us-1.2.3-2
  Scenario: An invited user is listed as invited until they join, then active; removal ends their sessions and their tenant
    Given the Owner of tenant "default-tenant" has invited a new user as "viewer"
    When the Owner of tenant "default-tenant" lists the tenant's users
    Then the new user is listed with status "invited"
    When the new user signs in through Kratos and accepts the invitation
    And the Owner of tenant "default-tenant" lists the tenant's users
    Then the new user is listed with status "active"
    When the Owner removes the new user
    Then the response status should be 204
    And the new user's Ory sessions were revoked
    And user.disabled is queued for the new user
    And the new user's next token exchange carries no tenant and no perms

@us-1.2.3
@ac-us-1.2.3-3
  Scenario: Inviting and removing a user are both audit-logged
    Given the Owner of tenant "default-tenant" has invited a new user as "viewer"
    And the new user signs in through Kratos and accepts the invitation
    When the Owner removes the new user
    Then the response status should be 204
    And the audit log holds "user.invited" by the Owner
    And the audit log holds "user.disabled" of the new user by the Owner
