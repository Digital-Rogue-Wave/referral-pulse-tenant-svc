@audit-trail
Feature: Every sensitive action writes an append-only audit record (US1.9.1)
  As the platform
  I want each operator action recorded once, with who, what, before, after and the request id
  So that nobody can act without a trace, and nobody can alter the trace

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.9.1
@ac-us-1.9.1-1
@super-admin
  Scenario: Audit rows cannot be changed or deleted, and every actor is user:, service: or super_admin:
    Given that company has an audit row
    Then updating that audit row is refused as append-only
    And deleting that audit row is refused as append-only
    And that audit row is unchanged
    When I send a PUT request to "/api/v1/tenant-settings" with body:
      """
      { "currencyCode": "EUR" }
      """
    Then the response status should be 200
    And that company's "tenant_setting.created" audit row is by the Owner, written "user:" and their id
    When campaign-service sends that company an audit.logged record of "program.updated"
    Then that company's "program.updated" audit row is by "service:campaign-service"
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin asks for break-glass access to the tenant because "incident INC-7: audit check"
    Then the response status should be 201
    And the tenant's audit log holds, with the reason "incident INC-7: audit check"
      | action                | actor  |
      | break_glass.requested | first  |

@us-1.9.1
@ac-us-1.9.1-2
  Scenario: An audited request writes one row with its X-Request-Id, and before and after carry no secret
    When I send a PUT request to "/api/v1/tenant-settings" with body:
      """
      { "currencyCode": "EUR" }
      """
    Then the response status should be 200
    When I send a PUT request to "/api/v1/tenant-settings" with body:
      """
      { "currencyCode": "USD" }
      """
    Then the response status should be 200
    And that company has 1 "tenant_setting.updated" audit row
    And that row is by the Owner, from currency "EUR" to "USD", with the response's request id
    When campaign-service sends that company an audit.logged record of "connection.rotated" whose after holds the signing secret "whsec_bdd_live_value"
    Then that company's "connection.rotated" audit row keeps the rotation time and key prefix but reads "[redacted]" for the signing secret

@us-1.9.1
@ac-us-1.9.1-3
  Scenario: A Keto-live action publishes audit.logged; a snapshot-checked one is audited without it
    When I send a PUT request to "/api/v1/tenant-settings" with body:
      """
      { "currencyCode": "EUR" }
      """
    Then the response status should be 200
    And the outbox holds one audit.logged for that company's "tenant_setting.created" audit row, with the Event Model fields
    When I submit a "access" data-subject request
    Then the response status should be 201
    And that company has 1 "data_subject_request.requested" audit row
    And the outbox holds no audit.logged for that company's "data_subject_request.requested" audit row

@extension
  Scenario: A refused change leaves no audit row
    Given I am a member of that billing company without tenant:settings
    When I send a PUT request to "/api/v1/tenant-settings" with body:
      """
      { "currencyCode": "USD" }
      """
    Then the response status should be 403
    And that company has 0 "tenant_setting.updated" audit rows

@extension
  Scenario: Only a transaction that opts in, like the retention sweep, can delete audit rows (F3)
    Given that company has an audit row
    When that company's audit rows are purged the way the retention sweeper does
    Then that company has 0 "bdd.audit_probe" audit rows
