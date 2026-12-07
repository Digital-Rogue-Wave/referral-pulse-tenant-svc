@tenant-provisioning
Feature: Tenant provisioning by a Super Admin (US1.1.1)
  As a Super Admin
  I want to provision a new tenant from the platform console
  So that a client can start using the platform

  The Super Admin is never a member of the client's tenant (Product Spec R-ACT-02): the tenant is created with its
  first Owner as an invited user, who becomes active by accepting the invitation (v5.2 DB Model users.status).

  Background:
    Given the application is running

@us-1.1.1
@ac-us-1.1.1-1
  Scenario: A provisioned tenant starts on the v5.2 defaults
    Given I am signed in as a Super Admin
    When I create the tenant "Acme Provisioned" in "FR" for the owner "owner-prov@acme.com"
    Then the response status should be 201
    And the new tenant row is on plan "trial" in "FR", region "eu-central-1", retention 24 months
    And the response holds an active tenant "Acme Provisioned"

@us-1.1.1
@ac-us-1.1.1-2
  Scenario: The first Owner is an invited user and tenant.created is queued once
    Given I am signed in as a Super Admin
    When I create the tenant "Acme Invited" in "DE" for the owner "owner-inv@acme.com"
    Then the response status should be 201
    And the new tenant has exactly one user: an invited "owner" "owner-inv@acme.com" with no Ory identity
    And the new tenant has exactly one pending "owner" invitation for "owner-inv@acme.com"
    And "tenant.created" is queued exactly once for the new tenant, keyed on its id, with plan "trial" and billing country "DE"
    And that tenant.created names the invited Owner and the platform source
    And the response carries neither the widget token secret nor the invitation token hash

@us-1.1.1
@ac-us-1.1.1-3
  Scenario: The creation is audit-logged with the Super Admin as actor
    Given I am signed in as a Super Admin
    When I create the tenant "Acme Audited" in "DE" for the owner "owner-aud@acme.com"
    Then the response status should be 201
    And the creation of the new tenant is audit-logged with the Super Admin as actor

@extension
  Scenario: The invited Owner accepts and the invited user becomes the active Owner
    Given I am signed in as a Super Admin
    And I create the tenant "Acme Joined" in "DE" for the owner "owner-join@acme.com"
    And the Owner's invitation link carries the token "bdd-prov-invite-token"
    And "owner-join@acme.com" is signed in with the Ory identity "kratos-prov-owner"
    When I send a POST request to "/api/v1/invitations/public/bdd-prov-invite-token/accept" with that token
    Then the response status should be 200
    And "owner-join@acme.com" is the active "owner" of the new tenant and still its only user
    And that tenant.created names the invited Owner and the platform source

@extension
  Scenario: The v5.3 body takes the company name, the owner email and a plan; the billing country comes later
    Given I am signed in as a Super Admin
    When I create the tenant "bdd-prov Grow Client" on plan "grow" for the owner "owner-grow@acme.com", with neither country nor slug
    Then the response status should be 201
    And the new tenant is on plan "grow" with no billing country, and tenant.created says so
    And the new tenant has exactly one pending "owner" invitation for "owner-grow@acme.com"

@extension
  Scenario: An unknown plan is refused and nothing is created
    Given I am signed in as a Super Admin
    When I send a POST request to "/api/platform/v1/tenants" with body:
      """
      { "company_name": "Acme Unknown Plan", "owner_email": "owner-noplan@acme.com", "plan": "platinum" }
      """
    Then the response status should be 400
    And no invitation exists for "owner-noplan@acme.com"

@extension
  Scenario: A taken slug is refused and nothing is created
    Given I am signed in as a Super Admin
    And I create the tenant "Acme Twice" in "DE" for the owner "owner-twice@acme.com"
    When I create another tenant with the same slug for the owner "owner-other@acme.com"
    Then the response status should be 409
    And the response should contain errorCode "duplicate_resource"
    And no invitation exists for "owner-other@acme.com"

@extension
  Scenario: Two companies with the same name can both sign up themselves
    When a company named "bdd-prov same" signs up through the Ory sign-up hook
    And another company named "bdd-prov same" signs up through the Ory sign-up hook
    Then both sign-ups created a tenant
    And the second tenant's slug is the first one's plus a 6-character suffix

@extension
  Scenario: A self sign-up without the company country creates no tenant
    When a company named "bdd-prov nocountry" signs up through the Ory sign-up hook without a country
    Then the sign-up was refused with status 400

@extension
  Scenario: An invalid owner email is refused
    Given I am signed in as a Super Admin
    When I send a POST request to "/api/platform/v1/tenants" with body:
      """
      { "company_name": "Acme Invalid", "owner_email": "not-an-email", "billing_country": "DE" }
      """
    Then the response status should be 400

@extension
  Scenario: A tenant Owner without the platform grant is refused
    Given I am signed in as a tenant Owner without the platform grant
    When I create the tenant "Acme Forbidden" in "DE" for the owner "owner-forbidden@acme.com"
    Then the response status should be 403
    And no invitation exists for "owner-forbidden@acme.com"

@extension
  Scenario: A service token cannot create tenants
    Given I have a service token for tenant "default-tenant"
    When I create the tenant "Acme Service" in "DE" for the owner "owner-service@acme.com"
    Then the response status should be 403
    And no invitation exists for "owner-service@acme.com"

  @public-endpoint
@extension
  Scenario: Creating a tenant requires authentication
    When I send a POST request to "/api/platform/v1/tenants" without any token
    Then the response status should be 401
