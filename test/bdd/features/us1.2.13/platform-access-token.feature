@super-admin
Feature: A Super Admin opens a tenant's dashboard with a platform access token (US1.2.13)
  As a Super Admin
  I open a tenant's dashboard with a platform access token minted for that tenant

  The token is sent to the ordinary endpoints; the gateway exchanges it on each call, re-checks the platform grant in Keto
  and writes the call to the tenant's audit trail. Kratos and Keto are stood in for (nock).

  Background:
    Given the application is running
    And a tenant with an Owner, and two Super Admins on the platform console

@us-1.2.13
@ac-us-1.2.13-1
  Scenario: The token is for one tenant, names the Super Admin and lasts 15 minutes
    When the first Super Admin asks for an access token for the tenant
    Then it is a 15-minute token carrying the tenant and the Super Admin as actor
    And platform.access_granted is queued for the tenant, naming the Super Admin and the end of the token
    When that access token is sent to tenant-service without the gateway
    Then the response status should be 401

@us-1.2.13
@ac-us-1.2.13-2
  Scenario: Every call made with it is in the tenant's audit trail under the Super Admin
    Given the first Super Admin asks for an access token for the tenant
    When that access token is used for GET "/api/v1/users"
    Then the gateway answers with a Super Admin token for the tenant holding every permission, valid at most one minute
    When that access token is used for POST "/api/v1/campaigns"
    Then the tenant's audit log holds these calls
      | action            | actor | method | uri               |
      | super_admin.read  | first | GET    | /api/v1/users     |
      | super_admin.write | first | POST   | /api/v1/campaigns |

@us-1.2.13
@ac-us-1.2.13-3
  Scenario: It is never trial-locked, and is refused for a closed tenant
    Given the first Super Admin asks for an access token for the tenant
    When the trial of the tenant is locked
    And that access token is used for GET "/api/v1/users"
    Then that token lists the tenant's users
    When the tenant is closed
    And that access token is used for GET "/api/v1/users"
    Then the response status should be 401
    When the first Super Admin asks for an access token for the tenant
    Then the response status should be 409

@extension
  Scenario: A Super Admin who signed in without a second factor gets no token
    Given the first Super Admin signed in without a second factor
    When the first Super Admin asks for an access token for the tenant
    Then the response status should be 403
