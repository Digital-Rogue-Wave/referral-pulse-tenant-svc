@assign-roles
Feature: The Owner assigns one of the four tenant roles (US1.3.1)
  As an Owner
  I can assign one of the four tenant roles — Owner, Campaign Manager, Analyst, Support Agent (Keto owner / operator /
  viewer / support) — to a user via PUT /v1/users/{id}/roles; no custom role exists

  Each scenario has its own tenant, with an Owner and members, so demoting an Owner touches no other scenario. Keto is
  stood in for (nock): it allows by default, and refuses the subjects a step names.

  Background:
    Given the application is running

@us-1.3.1
@ac-us-1.3.1-1
  Scenario: Only a holder of users:manage assigns roles, and only the four roles exist
    Given a tenant with an Owner, a Campaign Manager and an Analyst
    When the Campaign Manager, whose token claims users:manage but Keto refuses, sets the Analyst's role to "support"
    Then the response status should be 403
    When the Owner sets the Analyst's role to "admin"
    Then the response status should be 400
    And the Analyst's role is still "viewer"
    When the Owner sets the Analyst's role to "support"
    Then the response status should be 200
    When the Owner sets the Analyst's role to "operator"
    Then the response status should be 200
    When the Owner sets the Analyst's role to "owner"
    Then the response status should be 200
    And the Analyst's role is now "owner"

@us-1.3.1
@ac-us-1.3.1-2
  Scenario: A role change writes the Keto tuple and emits user.role_changed with previous_role
    Given a tenant with an Owner, a Campaign Manager and an Analyst
    When the Owner sets the Analyst's role to "operator"
    Then the response status should be 200
    And the Keto membership of the Analyst is queued as "operator"
    And user.role_changed is queued for the Analyst with role "operator" and previous_role "viewer"

@us-1.3.1
@ac-us-1.3.1-3
  Scenario: The last Owner cannot be demoted, but an Owner can step down while another remains
    Given a tenant with an Owner, a Campaign Manager and an Analyst
    When the Owner sets their own role to "operator"
    Then the response status should be 409
    And the error code is "last_owner"
    And the Owner's role is still "owner"
    When the Owner sets the Analyst's role to "owner"
    And the Owner sets their own role to "operator"
    Then the response status should be 200
    And the Owner's role is now "operator"
