@company-verification @owner-starts-kyb
Feature: The Owner starts company verification and reads its status (US1.6.4)
  As an Owner
  I can start company verification (POST /v1/verification → the KYB provider's hosted session URL; status →
  pending_review when the provider calls back) and read its status, reviewer notes and next step (GET /v1/verification)

  A fresh signed-up company per scenario; its Owner and the Super Admin go through the real HTTP stack and Postgres.
  The KYB provider is the fake adapter; its callback is applied as Event Ingestion's normalised result would be.
  Keto is the nock stand-in, so a tuple can be removed while the Owner's token still carries the permission.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.6.4
@ac-us-1.6.4-1
  Scenario: Starting verification needs tenant:settings checked live and returns the provider's hosted page; nothing is uploaded
    Then the only company verification routes are "GET /v1/verification" and "POST /v1/verification", and neither takes a body
    Given Keto holds the Owner role's tuples for me
    When I open a company verification session
    Then the response status should be 200
    And the session answer says "unverified" with a provider link
    And Keto was asked "tenant:settings" for my session
    And no verification case is stored yet, and the company's verification reads "unverified"
    Given Keto no longer holds my "tenant:settings" tuple, while my token still carries it
    When I open a company verification session
    Then the response status should be 403
    Given my token carries every permission but "tenant:settings"
    When I open a company verification session
    Then the response status should be 403

@us-1.6.4
@ac-us-1.6.4-2
  Scenario: The provider's callback moves the company to pending_review and stores references only
    Given I opened a company verification session
    When the KYB provider calls back for that session
    Then the company's verification reads "pending_review"
    And the case is "pending_review" and its evidence holds only the provider and its result reference
    And "tenant.verified" is in the outbox with status "pending_review" decided by "provider:fake"

@us-1.6.4
@ac-us-1.6.4-3
  Scenario: Reading the status needs tenant:read and gives each status with the reviewer's notes and the next step
    Then my verification read gives "unverified", no reviewer notes and the next step "start_verification"
    Given the company's verification is under review
    Then my verification read gives "pending_review", no reviewer notes and the next step "wait_for_review"
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then my verification read gives "rejected", the reviewer notes "Company not found in the registry" and the next step "resubmit"
    When I open a company verification session
    And the KYB provider calls back for that session
    And a Super Admin verifies that case with the reason "Registry extract matches"
    Then my verification read gives "verified", the reviewer notes "Registry extract matches" and the next step "none"
    Given my token carries only "tenant:read"
    Then my verification read gives "verified", the reviewer notes "Registry extract matches" and the next step "none"
    Given my token carries every permission but "tenant:read"
    When I read my company's verification
    Then the response status should be 403
