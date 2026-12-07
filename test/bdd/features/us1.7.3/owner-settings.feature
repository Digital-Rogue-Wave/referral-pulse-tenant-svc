@owner-settings
Feature: The Owner reads the tenant record and changes the tenant settings (US1.7.3)
  As an Owner
  I can read the tenant record (GET /v1/tenant) and update billing_country, legal address, VAT id and raw-event
  retention (6–36 months, default 24) through PATCH /v1/tenant/settings

  A fresh signed-up company per scenario; its Owner goes through the real HTTP stack and Postgres, and what is
  announced is read from the real outbox. Keto is the nock stand-in, so a tuple can be removed while the Owner's
  token still carries the permission.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.7.3
@ac-us-1.7.3-1
  Scenario: Reading the record needs tenant:read; changing the settings needs tenant:settings checked live
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    And the tenant record reads plan "trial", retention 24 and region "eu-central-1"
    Given Keto holds the Owner role's tuples for me
    When I change the Owner settings to:
      """
      { "retention_months": 12 }
      """
    Then the response status should be 200
    And Keto was asked "tenant:settings" for my session
    Given Keto no longer holds my "tenant:settings" tuple, while my token still carries it
    When I change the Owner settings to:
      """
      { "retention_months": 18 }
      """
    Then the response status should be 403
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    And the tenant settings read retention 12
    Given my token carries every permission but "tenant:settings"
    When I change the Owner settings to:
      """
      { "retention_months": 18 }
      """
    Then the response status should be 403
    Given my token carries only "tenant:read"
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    Given my token carries every permission but "tenant:read"
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 403

@us-1.7.3
@ac-us-1.7.3-2
  Scenario: A retention outside 6–36 months is refused with 422; the change is published as the snapshot retention jobs read
    When I change the Owner settings to:
      """
      { "retention_months": 5 }
      """
    Then the response status should be 422
    And the error code is "retention_out_of_range"
    When I change the Owner settings to:
      """
      { "retention_months": 37 }
      """
    Then the response status should be 422
    And the tenant settings read retention 24
    And no "tenant.settings_updated" is in the outbox
    When I change the Owner settings to:
      """
      { "retention_months": 6 }
      """
    Then the response status should be 200
    When I change the Owner settings to:
      """
      { "retention_months": 36 }
      """
    Then the response status should be 200
    And the latest "tenant.settings_updated" names "retention_months" and snapshots the company's billing country and retention 36

@us-1.7.3
@ac-us-1.7.3-3
  Scenario: The billing country, legal address and VAT id change in one audited change; only the country is published
    When I change the Owner settings to:
      """
      { "billing_country": "FR", "legal_address": { "line1": "1 rue de Rivoli", "postal_code": "75001", "city": "Paris", "country": "FR" }, "vat_id": "FR40303265045" }
      """
    Then the response status should be 200
    And the settings read billing country "FR", the Paris address and VAT id "FR40303265045"
    When I send a GET request to "/api/v1/tenant" with that token
    Then the tenant record's billing country is "FR"
    And the latest "tenant.settings_updated" names "billing_country,legal_address,vat_id", snapshots billing country "FR", and carries no address nor VAT id
    And that company has 1 "tenant.settings_updated" audit row
    And that audit row is by the Owner, from billing country "DE" to "FR", with the address and VAT id it set
    When I change the Owner settings to:
      """
      { "billing_country": "XX" }
      """
    Then the response status should be 400
    When I send the profile update with "billing_country" set to "IT"
    Then the response status should be 400
    And that company has 1 "tenant.settings_updated" audit row

@us-1.7.3
@ac-us-1.7.3-4
  Scenario: The website and the brand change like any setting and are published flat; null clears them
    When I change the Owner settings to:
      """
      { "website_url": "https://acme.com", "brand": { "logo_url": "https://cdn.acme.com/logo.png", "primary_color": "#1A2B3C", "font": "Inter" } }
      """
    Then the response status should be 200
    And the settings read website "https://acme.com", the brand and payout schedule "daily"
    And the latest "tenant.settings_updated" names "brand,website_url" and snapshots the website, the brand as brand_* fields and payout schedule "daily"
    When I change the Owner settings to:
      """
      { "brand": { "primary_color": "blue" } }
      """
    Then the response status should be 400
    When I change the Owner settings to:
      """
      { "website_url": null, "brand": null }
      """
    Then the response status should be 200
    And the settings read no website and no brand

@us-1.7.3
@ac-us-1.7.3-5
  Scenario: Changing the payout schedule asks for the Owner's password again (R-ACT-08)
    Given Kratos holds my password
    When I change the Owner settings to:
      """
      { "payout_schedule": "weekly" }
      """
    Then the response status should be 400
    And the error code is "missing_required_field"
    When I change the payout schedule to "weekly" with the password "not-my-password"
    Then the response status should be 401
    And the tenant settings read payout schedule "daily"
    When I change the payout schedule to "monthly" with my password
    Then the response status should be 400
    When I change the payout schedule to "weekly" with my password
    Then the response status should be 200
    And the tenant settings read payout schedule "weekly"
