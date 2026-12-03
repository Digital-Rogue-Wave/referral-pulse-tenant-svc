@data-region
Feature: The Owner sees the tenant data region (US1.7.4)
  As an Owner
  I can see the tenant data region (EU only: eu-central-1 default)

  A fresh signed-up company per scenario; its Owner goes through the real HTTP stack and Postgres. v5.2 API §8.3:
  "EU-only: eu-central-1 primary, eu-west-1 failover".

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.7.4
@ac-us-1.7.4-1
  Scenario: The region is shown on the tenant record and no route changes it
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    And the tenant record shows the data region "eu-central-1"
    When I change the Owner settings to:
      """
      { "data_region": "eu-west-1" }
      """
    Then the response status should be 400
    When I send the profile update with "data_region" set to "eu-west-1"
    Then the response status should be 400
    And the company's data region is still "eu-central-1"

@us-1.7.4
@ac-us-1.7.4-2
  Scenario: Only the EU regions are valid data regions
    Then the company was created in "eu-central-1" and tenant.created announced it
    And storing the data region "us-east-1" for the company is refused by the database
    And storing the data region "eu-west-1" for the company is accepted by the database
    And the company's data region is still "eu-west-1"

@us-1.7.4
@ac-us-1.7.4-3
  Scenario: tenant-service runs only in the EU regions, where the company's data is
    Then tenant-service runs in the company's data region "eu-central-1"
    And a tenant-service configured for "us-east-1" refuses to start
    And a tenant-service configured for "eu-west-1" starts
