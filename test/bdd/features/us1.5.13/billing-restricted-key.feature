@connection-events @fresh-tenant
Feature: The Owner adds a restricted key to the billing Connection (US1.5.13)
  As an Owner
  I add a restricted key to my billing Connection so that the platform can create discounts and credits

  The key is held by Nango, never by tenant_db. The go-live check that fails with restricted_key_missing
  (ac-us-1.5.13-3) is campaign-service's, from the direction of the connection events.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner has a "stripe" connection, pending verification

@us-1.5.13
@ac-us-1.5.13-1
  Scenario: With the key the Connection works both ways, and the key is not in our database
    When the Owner adds the restricted key "rk_test_us1513_0123456789"
    Then the connection's direction is "both", announced by connection.rotated
    And Nango holds the key "rk_test_us1513_0123456789" and tenant_db does not

@us-1.5.13
@ac-us-1.5.13-2
  Scenario: The test reads a customer, then creates and deletes a coupon
    Given the Owner adds the restricted key "rk_test_us1513_0123456789"
    When the Owner tests the connection
    Then the test answers 200, passed, and the connection is "active"
    And the provider received, through Nango
      | call                        |
      | GET /v1/customers?limit=1   |
      | POST /v1/coupons            |
      | DELETE /v1/coupons/cpn_bdd  |

@extension
  Scenario: A Stripe secret key is refused
    When the Owner adds the restricted key "sk_live_us1513_0123456789"
    Then that key is refused with 400
