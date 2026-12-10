@audit-log-read
Feature: The Owner consults the audit trail (US1.9.2)
  As an Owner
  I want to read who changed what, and when, newest first, with filters
  So that I can answer "who did this?" without asking support

  v5.3 API §3.17: the Owner reads the trail through the API (tenant:read, checked live in Keto); no API key or service
  token reaches it, and every read is itself an "audit_log.read" entry. It is kept for the tenant's lifetime plus
  12 months (DB Model §0.5, §12.3).

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner
    And that company changed its currency from "EUR" to "USD"

@us-1.9.2
@ac-us-1.9.2-1
  Scenario: The Owner filters the trail by actor, action, target and period
    Given that company's trail also holds "program.updated" by "service:campaign-service" on program "prog-bdd-1", 40 days ago
    When I read the audit log filtered by actor "the Owner"
    Then the response status should be 200
    And the entries are exactly the Owner's, every one of them
    When I read the audit log filtered by action "tenant_setting.updated"
    Then there is exactly 1 audit entry
    And the first audit entry is "tenant_setting.updated" by the Owner, from "EUR" to "USD"
    When I read the audit log filtered by target "program" "prog-bdd-1"
    Then there is exactly 1 audit entry
    And every audit entry is a "program.updated"
    When I read the audit log for the period from 60 to 30 days ago
    Then there is exactly 1 audit entry
    And every audit entry is a "program.updated"
    When I read the audit log for the period from 1 day ago to now
    Then the page holds every entry of that company in that period, and none from before it

@us-1.9.2
@ac-us-1.9.2-2
  Scenario: The Owner reads the trail through the API and the read is itself an audit entry; no API key or service token does
    When I send a GET request to "/api/v1/audit-log?action=tenant_setting.updated" with that token
    Then the response status should be 200
    And no audit entry carries an IP hash
    And the trail holds an "audit_log.read" entry by the Owner, with the filter action "tenant_setting.updated"
    When that company's secret API key calls "/api/v1/audit-log"
    Then the response status should be 403
    When a service holding a client-credentials token calls "/api/v1/audit-log"
    Then the response status should be 403

@us-1.9.2
@ac-us-1.9.2-3
@audit-retention
  Scenario: The nightly retention job keeps the trail for the tenant's lifetime plus 12 months
    Given an active tenant whose audit entry is 2 years old
    And a tenant closed 11 months ago, with an audit entry
    And a tenant closed 13 months ago, with an audit entry
    When the nightly retention job runs
    Then the active tenant's audit entry is kept
    And the tenant closed 11 months ago keeps its audit entry
    And the tenant closed 13 months ago has no audit entry left

@extension
  Scenario: The trail is newest first
    When I send a GET request to "/api/v1/audit-log" with that token
    Then the response status should be 200
    And the first audit entry is this very read, by the Owner
    And the next audit entry is "tenant_setting.updated" by the Owner, from "EUR" to "USD"
    And the audit entries are newest first

@extension
  Scenario: The trail is paged with cursors
    When I send a GET request to "/api/v1/audit-log?limit=1" with that token
    Then the response status should be 200
    And there is exactly 1 audit entry, and more after it
    When I follow the next cursor with that token
    Then the response status should be 200
    And the page holds an older audit entry than the first page

@extension
  Scenario: Another company's entries never show
    Given another company has an audit entry "bdd.other_company"
    When I send a GET request to "/api/v1/audit-log?action=bdd.other_company" with that token
    Then the response status should be 200
    And there is exactly 0 audit entries

@extension
  Scenario: Only the Owner may read it
    Given I am a member of that billing company without tenant:read
    When I send a GET request to "/api/v1/audit-log" with that token
    Then the response status should be 403
