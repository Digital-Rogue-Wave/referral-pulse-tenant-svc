@create-connection
Feature: A Campaign Manager sees which providers are connected (US1.5.10)
  As a Campaign Manager
  I see which providers are connected, without their configuration

  Which connections my campaigns require (ac-us-1.5.10-2) is read from the campaigns, in campaign-service. A fresh tenant
  per scenario; its members sign in through the real exchange.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner has created a "stripe" and a "borderless" connection
    And an Analyst, a Campaign Manager and a Support Agent of the tenant have signed in, Keto holding their roles' tuples

@us-1.5.10
@ac-us-1.5.10-1
  Scenario: The reduced view holds five fields
    When each of them lists the connections and retrieves each one
    Then the Campaign Manager is shown only the id, provider, purpose, direction and status of each connection

@us-1.5.10
@ac-us-1.5.10-3
  Scenario: A Support Agent sees no connection
    When each of them lists the connections and retrieves each one
    Then the Support Agent is refused with 403
