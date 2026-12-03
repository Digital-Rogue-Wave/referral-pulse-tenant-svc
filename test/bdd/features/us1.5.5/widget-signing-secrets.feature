@widget-signing-secrets
Feature: The Owner reads and rotates the widget signing secrets, each with its kid (US1.5.5)
  As an Owner
  I can read the two active widget signing secrets with their kid and rotate them, the previous one valid 7 days,
  so my backend can sign the one-hour widget token without downtime

  A fresh tenant per scenario, holding the secret signup mints; its Owner signs in through the real exchange. Event
  Ingestion is played by its service token. Event Ingestion's verification of the widget token (HS256, the kid, a retired
  kid refused with 401) is proven in event-service's tests and the live run. The signing snippet is the dashboard's.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the tenant holds the widget signing secret signup mints

@us-1.5.5
@ac-us-1.5.5-1
  Scenario: Reading and rotating require api_keys:manage, checked live; the secrets are shown in full
    When the Owner reads the widget signing secrets
    Then the read answers 200 with 1 secret in full, with its kid
    When the Owner rotates the widget signing secrets
    Then the rotation answers 200 with 2 secrets in full, each with its kid
    When Keto no longer holds api_keys:manage for the Owner
    And the Owner reads the widget signing secrets
    And the Owner rotates the widget signing secrets
    Then both are refused with 403 and the secrets are unchanged
    When a caller without a token reads and rotates the widget signing secrets
    Then neither is allowed without a token: 401

@us-1.5.5
@ac-us-1.5.5-2
  Scenario: After a rotation two kids verify for 7 days, then only the new one
    When the Owner rotates the widget signing secrets
    Then Event Ingestion is given the new kid and the previous one, the previous one until 7 days after the rotation
    When those 7 days have passed
    Then Event Ingestion is given only the new kid
    And the Owner's read shows only the new kid

@us-1.5.5
@ac-us-1.5.5-3
  Scenario: A rotation is audit-logged and announced without the secret
    When the Owner rotates the widget signing secrets
    Then the audit log holds one "tenant.widget_secret_rotated" row by the Owner
    And tenant.widget_secret_rotated is queued with the new kid and the previous one's end, without a secret
