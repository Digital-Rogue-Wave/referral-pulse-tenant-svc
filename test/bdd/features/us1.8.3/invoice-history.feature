@invoice-history
Feature: The Owner views the invoice history (US1.8.3)
  As an Owner
  I want my past invoices with their amounts and PDFs
  So that I can hand them to the accounts department

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.8.3
@ac-us-1.8.3-1
  Scenario: Invoices show date, amount, status and Stripe-hosted links; tenant-service stores references only
    Given that company has a live "Growth" subscription
    And Stripe holds a paid invoice of 4950 cents in euros for that company
    When I send a GET request to "/api/v1/billing/invoices" with that token
    Then the response status should be 200
    And the first invoice is dated, "paid", due 4950 and paid 4950 in "eur"
    And the first invoice links its PDF and its hosted page
    And tenant-service keeps no invoice of its own: no invoice table, only the Stripe customer reference

@us-1.8.3
@ac-us-1.8.3-2
  Scenario: Only the Owner sees the invoices; every other role gets 403
    Then a member of that company with the role "owner" gets 200 from "/api/v1/billing/invoices"
    And a member of that company with the role "operator" gets 403 from "/api/v1/billing/invoices"
    And a member of that company with the role "viewer" gets 403 from "/api/v1/billing/invoices"
    And a member of that company with the role "support" gets 403 from "/api/v1/billing/invoices"

@us-1.8.3
@ac-us-1.8.3-3
  Scenario: An empty page when no invoice exists, before and after the company becomes a Stripe customer
    When I send a GET request to "/api/v1/billing/invoices" with that token
    Then the response status should be 200
    And the invoice page is empty
    Given that company has a live "Growth" subscription
    When I send a GET request to "/api/v1/billing/invoices" with that token
    Then the response status should be 200
    And the invoice page is empty

@extension
  Scenario: The list is paged with Stripe's cursors
    Given that company has a live "Growth" subscription
    And Stripe holds 3 invoices for that company
    When I send a GET request to "/api/v1/billing/invoices?limit=2" with that token
    Then the response status should be 200
    And the page holds 2 invoices, has more, and its next cursor is "in_bdd_2"

@extension
  Scenario: A member without tenant:billing cannot see the invoices
    Given I am a member of that billing company without tenant:billing
    When I send a GET request to "/api/v1/billing/invoices" with that token
    Then the response status should be 403
