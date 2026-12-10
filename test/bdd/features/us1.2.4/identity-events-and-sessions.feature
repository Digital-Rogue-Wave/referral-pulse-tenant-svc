@identity-events @users-and-roles
Feature: Identity events, and a session index mirrored to Redis (US1.2.4)
  As the platform
  I emit user.registered, user.logged_in (audit-only), user.role_changed and user.disabled (v5.3), and keep a session index
  mirrored to Redis for sub-ms validation and revocation

  The events are read from the transactional outbox (event_outbox) as the relay publishes them. Sessions are opened by
  the real token exchange; "Redis is unavailable" makes the application's Redis client fail, as an outage would.

  Background:
    Given the application is running

@us-1.2.4
@ac-us-1.2.4-1
  Scenario: Every identity event carries tenant_id, user_id, role and actor, and never a credential
    Given the Owner of tenant "default-tenant" has invited a new user as "viewer"
    And the new user signs in through Kratos and accepts the invitation
    When the Owner changes the new user's role to "operator"
    And Ory reports that the new user signed in
    And the Owner removes the new user
    Then the outbox holds user.registered, user.role_changed, user.logged_in and user.disabled for the new user
    And each of them carries the tenant, the new user, a role and an actor
    And user.role_changed carries role "operator" and previous_role "viewer"
    And none of them carries an email, a token, a password or a secret

@us-1.2.4
@ac-us-1.2.4-2
  Scenario: A revoked session is refused on the very next request, through its Redis mirror keyed by token_hash
    Given a Campaign Manager of tenant "default-tenant" has signed in and exchanged their Hydra token
    Then the session is recorded with the token's hash and mirrored to Redis under that hash
    When the Owner of tenant "default-tenant" removes that Campaign Manager
    And the gateway exchanges the same Hydra token again
    Then the response status should be 401
    And the session is revoked in the table and gone from Redis

@us-1.2.4
@ac-us-1.2.4-3
  Scenario: With Redis down, the sessions table answers: valid sessions keep working and revoked ones stay refused
    Given a Campaign Manager of tenant "default-tenant" has signed in and exchanged their Hydra token
    And Redis is unavailable
    When the gateway exchanges the same Hydra token again
    Then the response status should be 200
    And the internal JWT still carries the Campaign Manager's tenant and permissions
    When the Owner of tenant "default-tenant" removes that Campaign Manager
    And the gateway exchanges the same Hydra token again
    Then the response status should be 401
