@super-admin
Feature: The Super Admin works from the platform console; tenant data only through break-glass (US1.3.5)
  As a Super Admin
  I work from a separate platform console; any tenant-data access is break-glass, time-boxed and audit-logged, and I
  never appear in tenant Keto tuples

  Super Admins sign in through the platform-console client; the gateway exchange turns their Hydra token into a
  platform token, or a read-only break-glass token inside an approved window. One Super Admin asks, a second approves
  (v5.2 Architecture §2.1). Keto is stood in for (nock); each Super Admin holds only platform:referralai#admin.

  Background:
    Given the application is running

@us-1.3.5
@ac-us-1.3.5-1
  Scenario: A break-glass session has a reason, a second admin's approval, a time limit, and an audit record at each step
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin asks for break-glass access to the tenant without a reason
    Then the response status should be 400
    When the first Super Admin asks for break-glass access to the tenant because "incident INC-42: payouts stuck"
    Then the response status should be 201
    And the request is pending and opens nothing yet
    When the first Super Admin approves their own request
    Then the response status should be 403
    When the second Super Admin approves the request
    Then the response status should be 200
    And the window is the first Super Admin's and closes one hour after it opened
    When the first Super Admin reads the tenant's users through the window
    Then the gateway answers with a read-only break-glass token for the tenant, valid at most one minute
    When the window's expiry job runs
    Then the first Super Admin can no longer read the tenant
    And the tenant's audit log holds, with the reason "incident INC-42: payouts stuck"
      | action                | actor  |
      | break_glass.requested | first  |
      | break_glass.granted   | second |
      | break_glass.read      | first  |
      | break_glass.expired   | system |

@us-1.3.5
@ac-us-1.3.5-2
  Scenario: No tenant Keto tuple references a Super Admin
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin asks for break-glass access to the tenant because "incident INC-43: audit request"
    And the second Super Admin approves the request
    And the first Super Admin reads the tenant's users through the window
    Then every Keto question about a Super Admin was asked in the platform namespace
    And no tuple tenant-service writes for the tenant has a Super Admin subject

@us-1.3.5
@ac-us-1.3.5-3
  Scenario: The tenant's team list never shows a Super Admin
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin asks for break-glass access to the tenant because "incident INC-44: support escalation"
    And the second Super Admin approves the request
    And the first Super Admin reads the tenant's users through the window
    And the first Super Admin signs in through the tenant dashboard client
    Then the Owner's team list holds the Owner only
    And no member row exists for either Super Admin
