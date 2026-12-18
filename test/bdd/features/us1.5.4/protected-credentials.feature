@protected-credentials
Feature: Connection credentials stay sealed in tenant-service and leave it only on the record (US1.5.4)
  As the platform
  I keep each Connection's secrets sealed in tenant_db, give Event Ingestion only the inbound signing secret, and hand
  an outbound credential to reward- or notification-service for one provider call, audited

  A fresh tenant per scenario; its Owner signs in through the real exchange. Event Ingestion, reward-service's payout
  worker and notification-service are played by their service tokens. That Event Ingestion drops its cached copy on
  connection.rotated and connection.revoked, and that reward-service keeps nothing after the provider call, are proven
  in their own tests and the live run.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

@us-1.5.4
@ac-us-1.5.4-1
  Scenario: Event Ingestion gets the signing secret by connection id, never an OAuth token or an outbound credential
    Given the Owner has a "paypal" connection, pending verification
    And Event Ingestion holds only its provider_connection.read capability
    When Event Ingestion looks the connection up by its id and asks for its credential
    Then the lookup answers 200 with the connection's signing secret and no OAuth token
    And the credential read is refused with 403

@us-1.5.4
@ac-us-1.5.4-2
  Scenario: Rotating and revoking reach Event Ingestion on its next refresh; every credential read is audited
    Given the Owner has a "paypal" connection, pending verification
    When notification-service reads the connection's credential twice
    Then the audit log holds 2 "connection.credential_read" rows by "service:notification-svc" for the connection
    When the Owner rotates the connection's signing secret to "paypal_us154_rotated_0000001"
    Then connection.rotated was emitted with rotated_at and an old_secret_valid_until 24 hours later
    And Event Ingestion's next lookup gives the new signing secret, the old one only until old_secret_valid_until
    When the Owner revokes the connection
    Then connection.revoked was emitted for it
    And Event Ingestion's lookup of the connection answers 404 and the shared revocation marker is set
    And notification-service's credential read for the connection answers 404
    And the audit log still holds 2 "connection.credential_read" rows by "service:notification-svc" for the connection

@us-1.5.4
@ac-us-1.5.4-1
  Scenario: A CRM's OAuth token is held by Nango, reaches notification-service on request and never Event Ingestion
    Given the Owner has a "hubspot" connection, pending verification
    And the Owner has authorised HubSpot through the connect link, and Event Ingestion reported it
    And Event Ingestion holds only its provider_connection.read capability
    When Event Ingestion looks the connection up by its id and asks for its credential
    Then the lookup answers 200 without the CRM's token, which tenant_db does not hold either
    And the credential read is refused with 403
    When notification-service reads the connection's credential twice
    Then each read gave the CRM's token "hubspot-us152-access-token"
    And the audit log holds 2 "connection.credential_read" rows by "service:notification-svc" for the connection

@us-1.5.4
@ac-us-1.5.4-3
  Scenario: The credential is opened only inside tenant-service, for one call by a granted service
    Given the Owner has a "borderless" connection, pending verification
    Then tenant_db holds the connection's api key only sealed, and no outbox row carries it
    When the payout worker reads the connection's credential
    Then the read answers 200 with the api key in clear and the connection's config
    When the Owner's own token asks for the connection's credential
    Then that read is refused with 403
