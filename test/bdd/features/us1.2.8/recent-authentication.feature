@create-api-keys
Feature: A change of money configuration needs a sign-in of the last five minutes (US1.2.8)
  As the platform
  I accept a money-configuration call only from a session authenticated in the last five minutes

  A fresh tenant per scenario; its Owner signs in through the real exchange. Kratos is stood in for (nock): it answers when
  the Owner last signed in. The dashboard's login flow with refresh=true renews that time. The payout schedule and closing
  the account are covered with US1.7.3 and the account closure.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

@us-1.2.8
@ac-us-1.2.8-1
  Scenario: On an older session every such call is refused and nothing is written
    Given the Owner last signed in 6 minutes ago
    When the Owner sends each of these calls
      | call                                  |
      | POST /api/v1/connections              |
      | POST /api/v1/connections/x/test       |
      | POST /api/v1/connections/x/rotate     |
      | DELETE /api/v1/connections/x          |
      | POST /api/v1/api-keys                 |
      | DELETE /api/v1/api-keys/x             |
      | GET /api/v1/tenant/widget-secret      |
      | POST /api/v1/tenant/widget-secret/rotate |
      | POST /api/v1/tenant/close             |
    Then each is refused with 401 "reauthentication_required"
    And the tenant is active, with no API key and no connection

@us-1.2.8
@ac-us-1.2.8-2
  Scenario: After signing in again the same call succeeds, with the same Idempotency-Key
    Given the Owner last signed in 6 minutes ago
    When the Owner asks for an API key with the Idempotency-Key "reauth"
    Then that call is answered with 401
    Given the Owner last signed in 0 minutes ago
    When the Owner asks for an API key with the Idempotency-Key "reauth"
    Then that call is answered with 201

@us-1.2.8
@ac-us-1.2.8-3
  Scenario: Lists and cancelling the closure do not need it
    Given the Owner last signed in 600 minutes ago
    And the tenant is closing
    When the Owner sends each of these calls
      | call                             |
      | GET /api/v1/connections          |
      | GET /api/v1/api-keys             |
      | POST /api/v1/tenant/close/cancel |
    Then each is answered with 200
