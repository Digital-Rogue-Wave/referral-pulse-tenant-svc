@company-verification @owner-verification-state
Feature: The Owner sees the verification state and why payouts are blocked (US1.6.3)
  As an Owner
  I see my verification state in the dashboard and a banner explaining that payouts are blocked until verified

  A fresh signed-up company per scenario; its Owner and the Super Admin go through the real HTTP stack and Postgres.
  The chip and the banner are drawn by the dashboard (no repo yet): here, what it reads. The chip is the status of
  GET /v1/verification and of GET /v1/tenant; the banner shows while that status is not verified, with the latest
  case's reason when rejected.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.6.3
@ac-us-1.6.3-1
  Scenario: The chip reads each of the four states, the same from both reads
    Then the chip reads "unverified"
    Given the company's verification is under review
    Then the chip reads "pending_review"
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then the chip reads "rejected"
    When I open a company verification session
    And the KYB provider calls back for that session
    Then the chip reads "pending_review"
    When a Super Admin verifies that case with the reason "Registry extract matches"
    Then the chip reads "verified"

@us-1.6.3
@ac-us-1.6.3-2
  Scenario: The banner shows while the company is not verified, with the reason when it is rejected
    Then the payout banner shows, without a reason
    Given the company's verification is under review
    Then the payout banner shows, without a reason
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then the payout banner shows with the reason "Company not found in the registry"
    When I open a company verification session
    And the KYB provider calls back for that session
    Then the payout banner shows, without a reason

@us-1.6.3
@ac-us-1.6.3-3
  Scenario: Once verified, the Owner's next read drops the banner, in the same session
    Given the company's verification is under review
    And the payout banner shows, without a reason
    When a Super Admin verifies that case with the reason "Registry extract matches"
    Then my next read with the same token, without signing in again, shows no payout banner
    And the decision is announced for my in-app feed as "verified"
