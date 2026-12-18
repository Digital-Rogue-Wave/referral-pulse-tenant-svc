@billing-plan
Feature: A trial that expires without a card is locked from a known day (US1.8.8)
  As the platform
  a trial that expires without a card pauses the tenant's campaigns for at most 90 days, then ends them; the account
  stays open

  Pausing, resuming and ending the campaigns is campaign-service's, from tenant.plan_state_changed. tenant-service keeps
  the day the 90 days are counted from.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.8.8
@ac-us-1.8.8-1
  Scenario: The lock stores its day and announces the state
    Given that company's trial expired without a card
    Then the trial lock of that company dates from now
    And that company's plan-state changes in the outbox are:
      | plan  | plan_state   | previous_state | reason        |
      | trial | trial_locked | ok             | trial_expired |

@us-1.8.8
@ac-us-1.8.8-2
  Scenario: Adding a card lifts the lock and forgets its day
    Given that company's trial expired without a card
    When that company adds a card
    Then that company has no trial lock

@us-1.8.8
@ac-us-1.8.8-3
  Scenario: After 90 days the account still opens and the lock keeps its day
    Given that company's trial expired without a card
    And that was 91 days ago
    When that company's trial is swept again
    Then the trial lock of that company dates from 91 days ago
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
