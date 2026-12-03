@company-verification @account-verification
Feature: Company verification runs as the account_verification workflow and gates payouts (US1.6.1)
  As the platform
  company verification runs as the account_verification Temporal workflow backing tenants.verification_status
  (unverified → pending_review → verified | rejected, 7-day SLA) and gates payout capability (Payout checkpoint gate 1)

  A fresh signed-up company per scenario; its Owner and the Super Admin go through the real HTTP stack and Postgres.
  The KYB provider is the fake adapter. AC3 runs the real workflow and its real activity on Temporal's time-skipping
  test server, so the 7 days pass in seconds. reward-service's gate 1 (a batch is neither created nor confirmed for a
  tenant not verified, reason tenant_unverified; reward approval does not read it) is proven in reward-service's tests
  and the live run: here, what the gate is told.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.6.1
@ac-us-1.6.1-1
  Scenario: Until a Super Admin verifies the company, the payout gate is told it is not verified
    Then nothing has told the payout gate yet, so it holds every batch of the company
    Given the company's verification is under review
    Then the payout gate is told "pending_review"
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then the payout gate is told "rejected"
    When I open a company verification session
    And the KYB provider calls back for that session
    Then the payout gate is told "pending_review"
    When a Super Admin verifies that case with the reason "Registry extract matches"
    Then the payout gate is told "verified"

@us-1.6.1
@ac-us-1.6.1-2
  Scenario: The workflow's ids are stored on the case, and every status change is announced as tenant.verified
    Given I opened a company verification session
    When the KYB provider calls back for that session
    Then the account_verification workflow was started and its id stored on the case
    When the KYB provider calls back for that session
    Then no second account_verification workflow was started
    When a Super Admin verifies that case with the reason "Registry extract matches"
    Then the account_verification workflow was signalled "verified"
    And tenant.verified was emitted once per change, in order: "unverified > pending_review > verified"

@us-1.6.1
@ac-us-1.6.1-3
  Scenario: A review left open 7 days raises the internal alert once; a review decided in time raises none
    Given the company's verification is under review
    And the account_verification workflow runs for that case
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    And the decision reaches the workflow
    Then the workflow ends "rejected"
    When I open a company verification session
    And the KYB provider calls back for that session
    And the account_verification workflow runs for that case
    And 7 days pass without a decision
    Then one "tenant_verification.sla_breached" alert is audited, by the service, for that case only
    When a Super Admin verifies that case with the reason "Registry extract matches"
    And the decision reaches the workflow
    Then the workflow ends "verified"
    And no second alert is audited
