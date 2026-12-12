@connection-events @fresh-tenant
Feature: A Campaign Manager enrolls a CRM list into a campaign (US1.5.11)
  As a Campaign Manager
  I pick a list of my CRM and start enrolling it into a campaign

  HubSpot is read through Nango (stood in for); notification-service, which reads the contacts, is stood in for too. The
  import's counts and refusals (GET /v1/participant-imports) are workflow-service's.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner has a "hubspot" connection, pending verification
    And the Owner has authorised HubSpot through the connect link, and Event Ingestion reported it

@us-1.5.11
@ac-us-1.5.11-1
  Scenario: The contact lists are shown with their size
    When the Owner asks for the CRM's lists
    Then the lists are "Customers 2026" with 42 contacts, and no list of companies

@us-1.5.11
@ac-us-1.5.11-2
  Scenario: Nothing starts without the lawful basis
    When the Owner enrolls list "11" without confirming the lawful basis
    Then the enrollment is refused with 422 "lawful_basis_required"

@us-1.5.11
@ac-us-1.5.11-3
  Scenario: The enrollment is handed over under the import_id it answers
    Given notification-service accepts a CRM list
    When the Owner enrolls list "11" with the lawful basis confirmed
    Then the enrollment answers 202 with the import_id notification-service was given
