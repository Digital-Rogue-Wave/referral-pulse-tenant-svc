@fresh-tenant
Feature: Inviting a member again, and joining a closing account, are refused clearly (US1.3.13)
  As an Owner
  I get a clear refusal when I invite someone who is already a member, and nobody can join my account while it is closing

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

@us-1.3.13
@ac-us-1.3.13-1
  Scenario: An active member cannot be invited
    Given "colleague" is an active member of the tenant
    When the Owner sends "colleague" an invitation as "viewer"
    Then the invitation is refused with 409 "user_already_member"

@us-1.3.13
@ac-us-1.3.13-2
  Scenario: Inviting a pending address again sends the invitation again
    Given the Owner sends "newcomer" an invitation as "viewer"
    When the Owner sends "newcomer" an invitation as "operator"
    Then the invitation answers 201, and "newcomer" holds one pending invitation, as "operator"

@us-1.3.13
@ac-us-1.3.13-3
  Scenario: While the tenant is closing nobody is invited and nobody joins
    Given "newcomer" holds an invitation to the tenant
    And the tenant is closing
    When the Owner sends "another" an invitation as "viewer"
    Then the invitation is refused with 409 "tenant_closing"
    When "newcomer" accepts the invitation
    Then the invitation is refused with 409 "tenant_closing"
    And "newcomer" is not a member of the tenant
