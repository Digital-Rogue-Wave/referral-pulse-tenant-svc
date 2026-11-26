@auth
Feature: A dashboard user's Kratos session becomes a short-lived internal JWT (US1.2.1)
  As a dashboard user
  I sign in through an Ory Kratos session and receive a short-lived internal JWT (≤ 15 min)
  carrying tenant_id, user_id and a perms[] snapshot resolved from Keto at issuance

  The gateway exchanges the Hydra access token at GET /internal/validate-token (API §2, Arch §13.1). Hydra's signing
  key and Keto are stood in for (nock); the exchange, the database, the Redis caches and the token signing are real.

  Background:
    Given the application is running

@us-1.2.1
@ac-us-1.2.1-1
  Scenario: The exchange mints an internal JWT of at most 15 minutes with the tenant, the user and perms
    Given a member of tenant "default-tenant" has signed in through Kratos and holds a Hydra access token
    When the gateway exchanges the Hydra access token
    Then the response status should be 200
    And the internal JWT expires at most 15 minutes after it was issued
    And the internal JWT carries the member's tenant_id and user_id, source "dashboard", key_type null and a perms list
    And the internal JWT verifies against tenant-service's published JWKS

@us-1.2.1
@ac-us-1.2.1-2
  Scenario: perms[] is exactly what the member's Keto tuples grant at issuance, across the thirteen namespaces
    Given a member of tenant "default-tenant" has signed in through Kratos and holds a Hydra access token
    And Keto holds the member's tuples of the "operator" role in that tenant, and nothing else
    When the gateway exchanges the Hydra access token
    Then the response status should be 200
    And Keto was asked, for that member and tenant, about every permission of the thirteen namespaces
    And the internal JWT's perms equal the member's "operator" tuples

@us-1.2.1
@ac-us-1.2.1-3
  Scenario: An expired or tampered internal JWT is rejected with 401
    Given I have a valid JWT for tenant "default-tenant"
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 200
    Given I have an expired JWT for tenant "default-tenant"
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 401
    Given I have a valid JWT for tenant "default-tenant" whose "tenant_id" was changed to "another-tenant" after signing
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 401

@extension
  Scenario: Request without Authorization header is rejected
    When I send a GET request to "/api/v1/billing/plan" without any token
    Then the response status should be 401
    And the response should contain errorCode "authentication_error"

@extension
  Scenario: Request with malformed JWT is rejected
    Given I have a malformed token "not.a.valid.jwt.at.all"
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 401

@extension
  Scenario: The exchange refuses a tampered Hydra token and a caller without the gateway secret
    Given a member of tenant "default-tenant" has signed in through Kratos and holds a Hydra access token
    When the gateway exchanges the Hydra access token with its "sub" changed to "kratos-someone-else" after signing
    Then the response status should be 401
    When the Hydra access token is presented for exchange without the gateway secret
    Then the response status should be 401
