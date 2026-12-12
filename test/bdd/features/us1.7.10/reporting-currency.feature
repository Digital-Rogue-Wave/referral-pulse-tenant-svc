@owner-settings
Feature: The account has a reporting currency, EUR by default (US1.7.10)
  As an Owner
  my account has a reporting currency, EUR by default

  Cross-campaign totals and unconverted budgets (ac-us-1.7.10-2, -3) are the dashboard's and campaign-service's.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.7.10
@ac-us-1.7.10-1
  Scenario: The tenant record returns it
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    And the response should contain a "reporting_currency" field with value "EUR"
