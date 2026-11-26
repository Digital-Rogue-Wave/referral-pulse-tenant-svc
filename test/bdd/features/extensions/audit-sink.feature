@audit-sink
Feature: The platform audit sink stores the other services' audit records
  As the platform
  I want every service's audit.logged record kept in the one audit log
  So that an Owner reads every change, whichever service made it (Product Spec R-CPL-01)

  The messages are handed to the real AuditSinkConsumer as SQS delivers them from audit-trail.fifo. campaign-service
  sends these records for Program changes (US1.1.3 AC3); its BDD proves the sending side.

  Background:
    Given the application is running

@extension
  Scenario: A Program change from campaign-service lands in audit_log with its before and after, once
    When campaign-service sends an audit.logged record of "program.updated" by "user:01JWNER0000000000000000OW" from ceiling 300000 to 250000
    And the same record is delivered again
    Then audit_log holds exactly one entry for that record, by "user:01JWNER0000000000000000OW", with before ceiling 300000 and after 250000

@extension
  Scenario: The catch-all audit.event of a service not yet moved is left out
    When a service sends a catch-all audit.event
    Then audit_log holds no entry for that tenant

@extension
  Scenario: A record outside the v5.2 actor form is refused
    When campaign-service sends an audit.logged record of "program.updated" by "01JWNER0000000000000000OW" from ceiling 300000 to 250000
    Then audit_log holds no entry for that tenant
