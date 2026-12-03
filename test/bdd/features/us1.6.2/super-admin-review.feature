@company-verification @super-admin-review
Feature: A Super Admin reviews the evidence and verifies or rejects a company, with a reason (US1.6.2)
  As a Super Admin
  I review submitted evidence and verify or reject a company with a reason (manual process)

  A fresh signed-up company per scenario; its Owner and the Super Admin (platform console, staff:kratos-bdd-staff) go
  through the real HTTP stack and Postgres. The KYB provider is the fake adapter and Temporal is the recording fake.
  notification-service turns tenant.verified into the Owner's email and in-app notice (its own tests and the live
  run): here, what it is told.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.6.2
@ac-us-1.6.2-1
  Scenario: Verify and reject both need a reason; reading the evidence and each decision are audited
    Given the company's verification is under review
    When a Super Admin opens that case's evidence
    Then the response status should be 200
    And the evidence read is audited by "super_admin:kratos-bdd-staff" for that case
    When a Super Admin verifies that case with no reason
    Then the response status should be 400
    When a Super Admin rejects that case with no reason
    Then the response status should be 400
    And the case is still under review, with no decision announced or audited
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then the response status should be 200
    And the audit log records "tenant.verified" by "super_admin:kratos-bdd-staff" with the reason "Company not found in the registry"
    When I open a company verification session
    And the KYB provider calls back for that session
    And a Super Admin verifies that case with the reason "Registry extract matches"
    Then the response status should be 200
    And the audit log records "tenant.verified" by "super_admin:kratos-bdd-staff" with the reason "Registry extract matches"

@us-1.6.2
@ac-us-1.6.2-2
  Scenario: Each decision signals its case's workflow and updates verification_status
    Given the company's verification is under review
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then verification_status is "rejected" on the company and on the case
    When I open a company verification session
    And the KYB provider calls back for that session
    Then verification_status is "pending_review" on the company and on the case
    When a Super Admin verifies that case with the reason "Registry extract matches"
    Then verification_status is "verified" on the company and on the case
    And each case's workflow was signalled its decision, in order: "rejected, verified"

@us-1.6.2
@ac-us-1.6.2-3
  Scenario: The Owner's notice of each decision is announced with the decision and its reason
    Given the company's verification is under review
    When a Super Admin rejects that case with the reason "Company not found in the registry"
    Then the Owner's notice is announced: "rejected" with the reason "Company not found in the registry"
    When I open a company verification session
    And the KYB provider calls back for that session
    And a Super Admin verifies that case with the reason "Registry extract matches"
    Then the Owner's notice is announced: "verified" with the reason "Registry extract matches"
