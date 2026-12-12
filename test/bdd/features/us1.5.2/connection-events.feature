@connection-events
Feature: A Connection turns active once proven, and announces every change and every failed job (US1.5.2)
  As the platform
  a Connection becomes active on the first verified inbound callback or a successful outbound test, and emits
  connection.created | verified | rotated | revoked and connection.sync_failed

  A fresh tenant per scenario; its Owner signs in through the real exchange. Event Ingestion, notification-service and
  reward-service are played by their service tokens; the provider's API is nock. reward-service's payout-Connection
  replica (gate 2) is proven in reward-service's tests and the live run.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

@us-1.5.2
@ac-us-1.5.2-1
  Scenario: The first signature-verified callback activates the Connection and emits connection.verified, once
    Given the Owner has a "stripe" connection, pending verification
    When Event Ingestion reports a verified callback for the Owner's connection
    Then the report answers 200 and the connection is "active"
    And connection.verified was emitted for it with source "callback"
    When Event Ingestion reports a verified callback for the Owner's connection
    Then connection.verified was emitted for it only once

@us-1.5.2
@ac-us-1.5.2-2
  Scenario: The outbound test reports success or failure, and a passing test activates the Connection
    Given the Owner has a "borderless" connection, pending verification
    And Borderless refuses the connection's api key
    When the Owner tests the connection
    Then the test answers 200, failed with "invalid_credentials", and the connection stays "pending_verification"
    Given Borderless accepts the connection's api key
    When the Owner tests the connection
    Then the test answers 200, passed, and the connection is "active"
    And connection.verified was emitted for it with source "test"

@us-1.5.2
@ac-us-1.5.2-3
  Scenario: A failed job emits connection.sync_failed with the job and the reason, never a credential
    Given the Owner has a "hubspot" connection, pending verification
    And the Owner has authorised HubSpot through the connect link, and Event Ingestion reported it
    When notification-service reports that job "delivery-01" failed because "HubSpot answered 401 for token hubspot-us152-access-token"
    Then the report answers 200 and the connection is still "active"
    And connection.sync_failed was emitted with the connection's facts, the job "delivery-01" and the reason "HubSpot answered 401 for token [redacted]"
    And no outbox row of the tenant holds one of the connection's credentials
    When a service without the connection_status.write capability reports a failed job
    Then that report is refused with 403 and nothing more is emitted
