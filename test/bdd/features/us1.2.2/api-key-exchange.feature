@api-key-exchange
Feature: The gateway exchanges an API key for an internal JWT (US1.2.2)
  As the gateway
  I validate API keys and mint an internal JWT (source api_key, key_type, key_id)
  so that downstream services only ever see a JWT (GET /internal/validate-token)

  The Owner of the tenant creates the keys through the real API; the exchange, the key cache (Redis) and the token
  signing are real.

  Background:
    Given the application is running

@us-1.2.2
@ac-us-1.2.2-1
  Scenario: A secret and a publishable key each become a JWT with source api_key and their key_type
    Given the Owner of tenant "default-tenant" has created a "secret" API key
    When the gateway exchanges that API key
    Then the response status should be 200
    And the internal JWT carries source "api_key", key_type "secret", the key's id and tenant, and no perms
    Given the Owner of tenant "default-tenant" has created a "publishable" API key
    When the gateway exchanges that API key
    Then the response status should be 200
    And the internal JWT carries source "api_key", key_type "publishable", the key's id and tenant, and no perms

@us-1.2.2
@ac-us-1.2.2-2
  Scenario: A revoked key is refused with 401 at once, though it was just cached
    Given the Owner of tenant "default-tenant" has created a "secret" API key
    And the gateway has exchanged that API key successfully, so it is cached
    When the Owner revokes that API key
    And the gateway exchanges that API key
    Then the response status should be 401
    And the response should contain errorCode "invalid_api_key"

@us-1.2.2
@ac-us-1.2.2-3
  Scenario: No service accepts a raw API key, and an API-key JWT opens no configuration route
    Given the Owner of tenant "default-tenant" has created a "secret" API key
    When the raw API key is sent straight to "/api/v1/users" as a bearer token
    Then the response status should be 401
    When the raw API key is sent straight to "/api/v1/users" in X-Api-Key
    Then the response status should be 401
    When the gateway exchanges that API key
    And the internal JWT it returned is sent to "/api/v1/users"
    Then the response status should be 403

@extension
  Scenario: A key issued before v5.2 still exchanges, and its stored hash moves to SHA-256
    Given tenant "default-tenant" has a "secret" API key stored with the pre-v5.2 peppered hash
    When the gateway exchanges that API key
    Then the response status should be 200
    And the key's stored hash is now the SHA-256 of the key
