@connection-events @fresh-tenant
Feature: A Connection test answers with a result, not an error (US1.5.9)
  As an Owner
  I read the result of a Connection test as a result, not as an error

  The provider behind Nango is stood in for (nock); the directly integrated providers are covered with US1.5.2 and in the
  unit tests, account_not_enabled (PayPal payouts) included.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner has a "tremendous" connection, pending verification

@us-1.5.9
@ac-us-1.5.9-1
@ac-us-1.5.9-2
  Scenario: Each failure is a 200 that says why
    When the Owner tests the connection
    Then the test answers 200, failed with "invalid_credentials", and the connection stays "pending_verification"
    Given the Owner has authorised the connection on the connect link's page
    And the provider refuses Nango's calls with 403
    When the Owner tests the connection
    Then the test answers 200, failed with "insufficient_scope", and the connection stays "pending_verification"
    Given the provider refuses Nango's calls with 500
    When the Owner tests the connection
    Then the test answers 200, failed with "provider_unavailable", and the connection stays "pending_verification"

@us-1.5.9
@ac-us-1.5.9-3
  Scenario: A test that passes activates the Connection
    Given the Owner has authorised the connection on the connect link's page
    When the Owner tests the connection
    Then the test answers 200, passed, and the connection is "active"
