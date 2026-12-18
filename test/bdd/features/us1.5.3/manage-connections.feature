@manage-connections
Feature: The Owner rotates, revokes, lists and retrieves Connections (US1.5.3)
  As an Owner
  I can rotate a Connection's signing secret (the old one honoured 24 h), revoke a Connection, and list and retrieve
  Connections, never seeing a secret

  A fresh tenant per scenario; its Owner signs in through the real exchange. Event Ingestion and notification-service
  are played by their service tokens. Event Ingestion's receiver itself (verifying with both secrets, answering 404
  once revoked) is proven in event-service's tests and the live run.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

@us-1.5.3
@ac-us-1.5.3-1
  Scenario: After a rotation both signing secrets verify for 24 hours, then only the new one
    Given the Owner has a "stripe" connection, pending verification
    When the Owner rotates the connection's signing secret to "whsec_us153_rotated_0123456789"
    Then the rotation answers 200 and shows no secret
    And connection.rotated was emitted with rotated_at and an old_secret_valid_until 24 hours later
    And Event Ingestion is given the new secret and the old one, the old one until old_secret_valid_until
    When those 24 hours have passed
    Then Event Ingestion is given only the new secret

@us-1.5.3
@ac-us-1.5.3-2
  Scenario: Revoking sets the Connection revoked; the receiver gets 404 for it and outbound sync stops
    Given the Owner has a "hubspot" connection, pending verification
    And Event Ingestion and notification-service can both read the connection
    When the Owner revokes the connection
    Then the revocation answers 204 and the connection is "revoked"
    And connection.revoked was emitted for it
    And Event Ingestion's lookup of the connection answers 404 and the shared revocation marker is set
    And notification-service's credential read for the connection answers 404

@us-1.5.3
@ac-us-1.5.3-3
  Scenario: Listing and retrieving never show a secret, and little without api_keys:manage (v5.5 US1.5.10)
    Given the Owner has a "stripe" connection, pending verification
    When the Owner lists the connections and retrieves that one
    Then both answer 200 with the connection and none of its secrets
    When Keto no longer holds api_keys:manage for the Owner
    And the Owner lists the connections and retrieves that one
    Then both answer 200 with the id, provider, purpose, direction and status only
    When a caller without a token lists the connections and retrieves that one
    Then both are refused with 401
