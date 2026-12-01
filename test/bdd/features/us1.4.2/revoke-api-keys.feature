@revoke-api-keys
Feature: The Owner revokes an API key with immediate effect, for good (US1.4.2)
  As an Owner
  I can list keys (last 4 chars only) and revoke one with immediate effect (api_key.revoked, Redis invalidation)

  A fresh tenant per scenario; its Owner signs in through the real exchange, with the owner role's tuples in the
  stand-in Keto. The key is presented the way Traefik forwards it to the gateway exchange. Event Ingestion's own key
  cache drops the key on api_key.revoked (event-service unit tests and the live run).

  Background:
    Given the application is running

@us-1.4.2
@ac-us-1.4.2-1
  Scenario: A revoked key is refused on the very next request, though it was just accepted and cached
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "secret" key labelled "Backend"
    When the gateway exchanges the key
    Then the exchange answers 200 for the tenant, and the key's resolution is cached
    When the Owner revokes the key because "leaked in a public repo"
    Then the revocation answered 204 and the key's cached resolution is gone
    And the gateway refuses the key on its next request with 401

@us-1.4.2
@ac-us-1.4.2-2
  Scenario: api_key.revoked is published and the row keeps when, by whom and why it was revoked
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "secret" key labelled "Backend"
    When the Owner revokes the key because "leaked in a public repo"
    Then api_key.revoked was emitted with the key's id, type, last four characters and the Owner as actor
    And the key's row is still there with revoked_at, the Owner as revoked_by and the reason
    And the audit log holds api_key.revoked by the Owner with the reason

@us-1.4.2
@ac-us-1.4.2-3
  Scenario: A revoked key cannot be brought back
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "secret" key labelled "Backend"
    And the Owner revokes the key because "leaked in a public repo"
    When the Owner tries to revoke it again, rotate it and relabel it
    Then each attempt is refused with 409
    And the key is still revoked, unchanged, and the gateway still refuses it
