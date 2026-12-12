@widget-signing-secrets
Feature: Rotating the widget secret twice within the overlap is refused (US1.7.8)
  As an Owner
  I am told to wait when I rotate the widget secret twice within the overlap

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the tenant holds the widget signing secret signup mints

@us-1.7.8
@ac-us-1.7.8-1
@ac-us-1.7.8-2
  Scenario: A second rotation waits for the end of the 7 days
    When the Owner rotates the widget signing secrets
    Then the rotation is accepted
    When the Owner rotates the widget signing secrets
    Then that rotation is refused with 409 until the previous secret ends, and the secrets are unchanged
    When those 7 days have passed
    And the Owner rotates the widget signing secrets
    Then the rotation is accepted

@us-1.7.8
@ac-us-1.7.8-3
  Scenario: The read and the rotation need a recent sign-in
    Given the Owner last signed in 6 minutes ago
    When the Owner sends each of these calls
      | call                                     |
      | GET /api/v1/tenant/widget-secret         |
      | POST /api/v1/tenant/widget-secret/rotate |
    Then each is refused with 401 "reauthentication_required"
