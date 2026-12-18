@owner-settings
Feature: The Owner sets the URL of the privacy notice (US1.7.9)
  As an Owner
  I set the URL of my privacy notice in the tenant settings

  That resolve-link returns it in the claim object (ac-us-1.7.9-3) is workflow-service's, from tenant.settings_updated.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.7.9
@ac-us-1.7.9-1
@ac-us-1.7.9-2
  Scenario: It is stored, read back and announced
    When I change the Owner settings to:
      """
      { "privacy_notice_url": "https://acme.com/privacy" }
      """
    Then the response status should be 200
    And the settings and the tenant record read privacy notice "https://acme.com/privacy"
    And the latest tenant.settings_updated carries privacy notice "https://acme.com/privacy"
    When I change the Owner settings to:
      """
      { "privacy_notice_url": "javascript:alert(1)" }
      """
    Then the response status should be 400
