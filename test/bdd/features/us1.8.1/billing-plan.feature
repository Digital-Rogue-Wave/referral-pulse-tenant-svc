@billing-plan
Feature: The Owner sees the current plan and its referral ARR cap (US1.8.1)
  As an Owner
  I want to see my plan, its referral ARR cap and how close my referral ARR is to it
  So that I know when to upgrade

  A fresh signed-up company per scenario, through the real HTTP stack and Postgres. v5.3 API `GET /v1/billing/plan`:
  plan, plan_state, trial_ends_at, card_on_file, cap{referral_arr, currency}, usage{referral_arr_12m, computed_at},
  period. Plans are capped by referral ARR only (Product Spec R-ACT-10, #118): Grow ≤ €50K, Scale ≤ €100K, Enterprise
  unlimited; nothing is counted any more. Analytics computes the trailing-12-month referral ARR daily and publishes
  `analytics.referral_arr_computed`, which reaches this service's queue.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.8.1
@ac-us-1.8.1-1
  Scenario: A new company reads its trial: no cap, no referral ARR yet, the trial window as the period
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 200
    And the plan is "trial" in state "ok" over the trial window, with no card on file
    And the plan's referral ARR cap is none in "EUR"
    And no referral ARR has been computed
    When I send a GET request to "/api/v1/billing/usage" with that token
    Then the response status should be 404

@us-1.8.1
@ac-us-1.8.1-1
  Scenario: On Grow, analytics' daily referral ARR is shown against the €50K cap, and reaching it marks the plan cap_reached
    Given that company has a live "grow" subscription
    When analytics reports a referral ARR of 2500000 for that company computed at "2026-12-05T02:00:00Z"
    And I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 200
    And the plan's referral ARR cap is 5000000 in "EUR"
    And the referral ARR is 2500000 computed at "2026-12-05T02:00:00.000Z"
    And the plan state is "ok"
    When analytics reports a referral ARR of 5000000 for that company computed at "2026-12-06T02:00:00Z"
    And I send a GET request to "/api/v1/billing/plan" with that token
    Then the referral ARR is 5000000 computed at "2026-12-06T02:00:00.000Z"
    And the plan state is "cap_reached"
    When analytics reports a referral ARR of 100 for that company computed at "2026-12-04T02:00:00Z"
    And I send a GET request to "/api/v1/billing/plan" with that token
    Then the referral ARR is 5000000 computed at "2026-12-06T02:00:00.000Z"
    And that company's plan-state changes in the outbox are:
      | plan | plan_state  | previous_state | reason      |
      | grow | cap_reached | ok             | cap_reached |
    When analytics reports a referral ARR of 4000000 for that company computed at "2026-12-07T02:00:00Z"
    Then that company's plan-state changes in the outbox are:
      | plan | plan_state  | previous_state | reason      |
      | grow | cap_reached | ok             | cap_reached |
      | grow | ok          | cap_reached    | cap_cleared |

@extension
  Scenario: The sold plans are offered, each with its referral ARR cap and a price field
    When I send a GET request to "/api/v1/billing/plans" without any token
    Then the response status should be 200
    And the plans offered are "enterprise, grow, scale"
    And every plan has its referral ARR cap in "EUR" and a "price" field

@extension
  Scenario: The plan usage percentage is the referral ARR over the plan's cap
    Given that company has a live "grow" subscription
    And analytics reports a referral ARR of 2500000 for that company computed at "2026-12-06T02:00:00Z"
    When I send a GET request to "/api/v1/tenants/stats" with that token
    Then the response status should be 200
    And the response should contain a "plan_usage_percentage" field with value "50"

@us-1.8.1
@ac-us-1.8.1-3
  Scenario: Only the Owner sees the plan; every other role gets 403
    Then a member of that company with the role "owner" gets 200 from "/api/v1/billing/plan"
    And a member of that company with the role "operator" gets 403 from "/api/v1/billing/plan"
    And a member of that company with the role "viewer" gets 403 from "/api/v1/billing/plan"
    And a member of that company with the role "support" gets 403 from "/api/v1/billing/plan"
