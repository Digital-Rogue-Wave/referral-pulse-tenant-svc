@revoke-api-keys
Feature: The Owner lists the API keys and revokes one (US1.4.5)
  As an Owner
  I list my API keys and revoke one

  The edge dropping a revoked key within 60 seconds is event-service's (its key cache); here the key is refused at the
  gateway exchange at once.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "secret" key labelled "Backend"

@us-1.4.5
@ac-us-1.4.5-1
  Scenario: The list shows what identifies a key, never the key
    When the Owner lists the keys
    Then the list shows that key with its type, label, prefix, last4, status "active" and last_used_at, never its value

@us-1.4.5
@ac-us-1.4.5-2
@ac-us-1.4.5-3
  Scenario: A revoked key is refused and stays listed as revoked
    When the Owner revokes that key
    And the Owner lists the keys
    Then the list shows that key with its type, label, prefix, last4, status "revoked" and last_used_at, never its value
    And the gateway refuses that key with 401
