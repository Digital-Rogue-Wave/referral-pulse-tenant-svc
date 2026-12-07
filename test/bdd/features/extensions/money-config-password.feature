@create-api-keys @money-config-password
Feature: Changing money configuration asks for the password again (v5.3 Product Spec R-ACT-08, API §2)
  As an Owner
  a change to a Connection, an API key or the widget secret asks for my password again, as the payout schedule does;
  without it, or with a wrong one, nothing changes

  A fresh tenant per scenario; its Owner signs in through the real exchange and Kratos is stood in for the password
  check. Rows are deleted afterwards.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

  Scenario Outline: Without the password a change is refused with 400 and nothing is written
    When the Owner sends "<method> <path>" without the password
    Then the change is refused with 400 "missing_required_field" on "password"
    And the tenant has no API key and no connection

    Examples:
      | method | path                                   |
      | POST   | /api/v1/api-keys                       |
      | POST   | /api/v1/connections                    |
      | POST   | /api/v1/tenant/widget-secret/rotate    |

  Scenario: A wrong password is refused with 401 and nothing is written
    When the Owner creates a "secret" key labelled "Backend" with the password "not-mine"
    Then the change is refused with 401 "authentication_error"
    And the tenant has no API key and no connection

  Scenario: Reading needs no password
    Given the Owner creates a "publishable" key labelled "Website"
    When the Owner lists the API keys without the password
    Then the list answers 200 with that key
