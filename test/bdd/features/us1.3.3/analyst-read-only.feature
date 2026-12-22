@analyst-read-only
Feature: The Analyst is strictly read-only (US1.3.3)
  As an Analyst (viewer)
  I have strictly read-only access (programs, campaigns, variants, referrals, rewards, payouts, analytics:read) — never
  analytics:query, never a Connection's configuration (v5.5), never a recommendation dismiss; no separate Viewer role exists

  The Analyst signs in through tenant-service's own exchange, so their internal JWT carries what Keto (stood in for by
  nock) holds for the viewer role, and the live checks ask the same stand-in. Each scenario has its own tenant.

  Background:
    Given the application is running

@us-1.3.3
@ac-us-1.3.3-1
  Scenario: Every mutating tenant-service endpoint refuses the Analyst
    Given an Analyst of a fresh tenant has signed in, Keto holding the viewer role's tuples for them
    When the Analyst calls every POST, PUT, PATCH and DELETE route of tenant-service, except public routes and these routes on their own record
      | method | path                                 |
      | PUT    | /v1/me/notification-preferences      |
      | DELETE | /v1/me/notification-preferences      |
      | POST   | /v1/invitations/public/:token/accept |
      | POST   | /v1/tenants                          |
    Then every one of those calls is refused with 403

@us-1.3.3
@ac-us-1.3.3-2
  Scenario: The Analyst reads exactly the eight catalogue reads; of Connections they may see which exist (v5.5 US1.5.10)
    Given an Analyst of a fresh tenant has signed in, Keto holding the viewer role's tuples for them
    Then the Analyst's internal JWT carries exactly these permissions
      | permission     |
      | programs:read  |
      | campaigns:read |
      | variants:read  |
      | referrals:read |
      | rewards:read   |
      | payouts:read   |
      | feedback:read  |
      | analytics:read |
    When the Analyst reads their own profile
    Then the response status should be 200
    And the profile says the role is "viewer"
    When the Analyst lists the tenant's Connections
    Then the response status should be 200

@us-1.3.3
@ac-us-1.3.3-3
  Scenario: No role beyond the four catalogue roles can be created or assigned
    Given an Analyst of a fresh tenant has signed in, Keto holding the viewer role's tuples for them
    When the Analyst's Owner sets the Analyst's role to "analyst"
    Then the response status should be 400
    When the Owner invites "us133-extra@acme.com" as "admin"
    Then the response status should be 400
    And the Analyst's stored role is still "viewer"
    And the database refuses a role named "admin", and refuses it as a member's role
    And exactly the roles owner, operator, support and viewer exist
