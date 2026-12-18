@account-closure
Feature: The Owner closes the account (v5.3 Product Spec R-ACT-12, API §3.17)
  As an Owner
  I want to close my account, with a window to export my data first
  So that the account ends cleanly, and I can change my mind during the window

  POST /v1/tenant/close (Owner, checked live, recent sign-in) sets the account closing and opens a 30-day
  read-and-export window (tenant.closing); POST /v1/tenant/close/cancel ends it. When the window has passed, the
  deletion sweep removes the data and announces tenant.closed. Kratos is stood in for (nock).

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@r-act-12
  Scenario: Closing opens a 30-day read-only export window, which the Owner can cancel
    When I close the account
    Then the response status should be 200
    And the account is closing, with an export window ending in 30 days
    And tenant.closing is in the outbox, requested by me, with that window
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    When I change the account's settings
    Then the response status should be 403
    And the error code is "tenant_closing"
    When I cancel the closure
    Then the response status should be 200
    And the account is active, with no export window
    When I change the account's settings
    Then the response status should be 200

@r-act-12
  Scenario: Without a recent sign-in nothing is closed (v5.5 US1.2.8)
    Given I last signed in 6 minutes ago
    When I close the account
    Then the response status should be 401
    And the error code is "reauthentication_required"
    And the account is active, with no export window

@r-act-12
  Scenario: Once the export window has passed, the data is deleted and tenant.closed announced
    When I close the account
    And the export window has passed and the deletion sweep runs
    Then the account is closed and its data deleted
    And tenant.closed is in the outbox, requested by me, with the window and the closing time
