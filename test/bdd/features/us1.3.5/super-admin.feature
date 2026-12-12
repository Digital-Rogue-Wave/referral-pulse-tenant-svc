@super-admin
Feature: The Super Admin is production support with permanent full access to every tenant (US1.3.5)
  As a Super Admin
  I work from the platform console and reach any tenant through the ordinary tenant endpoints, every access
  audit-logged, and I never appear in tenant Keto tuples

  Super Admins sign in through the platform-console client; the gateway exchange turns their Hydra token into a
  platform token. With it they ask for a 15-minute platform access token for one tenant (v5.5 US1.2.13), which the
  gateway exchanges on each call for a Super Admin token of that tenant: every permission, valid one minute at most, each call written to the tenant's audit trail as super_admin.read or super_admin.write
  (v5.3 Product Spec R-ACT-02, API §3.17: no break-glass request, approval or expiry). Keto is stood in for (nock);
  each Super Admin holds only platform:referralai#admin.

  Background:
    Given the application is running

@us-1.3.5
@ac-us-1.3.5-1
  Scenario: A Super Admin reads and acts on a tenant with full access, and every call is audit-logged
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin calls GET "/api/v1/users" on the tenant
    Then the gateway answers with a Super Admin token for the tenant holding every permission, valid at most one minute
    And that token lists the tenant's users
    When the second Super Admin calls POST "/api/v1/invitations" on the tenant
    Then the response status should be 200
    And the tenant's audit log holds these calls
      | action            | actor  | method | uri                 |
      | super_admin.read  | first  | GET    | /api/v1/users       |
      | super_admin.write | second | POST   | /api/v1/invitations |

@us-1.3.5
@ac-us-1.3.5-1
  Scenario: A staff identity without the platform admin grant cannot reach a tenant
    Given a tenant with an Owner, and two Super Admins on the platform console
    And the second Super Admin loses the platform admin grant
    When the second Super Admin calls GET "/api/v1/users" on the tenant
    Then the response status should be 403
    And the tenant's audit log holds no row

@us-1.3.5
@ac-us-1.3.5-2
  Scenario: No tenant Keto tuple references a Super Admin
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin calls GET "/api/v1/users" on the tenant
    Then every Keto question about a Super Admin was asked in the platform namespace
    And no tuple tenant-service writes for the tenant has a Super Admin subject

@us-1.3.5
@ac-us-1.3.5-3
  Scenario: The tenant's team list never shows a Super Admin
    Given a tenant with an Owner, and two Super Admins on the platform console
    When the first Super Admin calls GET "/api/v1/users" on the tenant
    And the first Super Admin signs in through the tenant dashboard client
    Then the Owner's team list holds the Owner only
    And no member row exists for either Super Admin
