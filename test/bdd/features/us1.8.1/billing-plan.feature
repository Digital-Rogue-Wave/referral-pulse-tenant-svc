@billing-plan
Feature: The Owner sees the current plan and its limits (US1.8.1)
  As an Owner
  I want to see my plan, what it allows and how much of it I use
  So that I know when to upgrade

  A fresh signed-up company per scenario, through the real HTTP stack and Postgres. v5.2 API §3.17: "Current plan,
  period, usage counters (events, participants; …)". The counters are pushed by their producers: event-service
  reports the accepted events, workflow-service each participant created.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.8.1
@ac-us-1.8.1-1
  Scenario: The Owner reads the plan, the month the counters cover, and the events and participants counted
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 200
    And the plan is "free" for the current calendar month
    And the usage of "events" is 0 with no plan limit
    And the usage of "participants" is 0 with no plan limit
    When event-service reports 120 "events" for that company
    And workflow-service reports 3 "participants" for that company
    And I send a GET request to "/api/v1/billing/plan" with that token
    Then the usage of "events" is 120 with no plan limit
    And the usage of "participants" is 3 with no plan limit
    And a service without the usage.write capability is refused when it reports "events" for that company
    When I send a GET request to "/api/v1/billings/subscription" with that token
    Then the response status should be 404
    When I send a GET request to "/api/v1/billing/usage" with that token
    Then the response status should be 404

@extension
  Scenario: All five plans are offered, each with its SDK limit and a price field
    When I send a GET request to "/api/v1/billing/plans" without any token
    Then the response status should be 200
    And the plans offered are "Free, Starter, Growth, Scale, Enterprise"
    And every plan has an "sdk_requests_per_minute" limit and a "price" field

@extension
@evidence-conflicting
  Scenario: The plan carries every plan limit as a usage counter with its live value (v5.2 API)
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 200
    And the usage of "seats" is 1 of 2
    And every limit of the "Free" plan is listed in the usage

@extension
@evidence-conflicting
  Scenario: The plan usage percentage is seats in use over the plan's seat limit
    When I send a GET request to "/api/v1/tenants/stats" with that token
    Then the response status should be 200
    And the response should contain a "plan_usage_percentage" field with value "50"

@us-1.8.1
@ac-us-1.8.1-2
  Scenario: The plan sets the SDK rate limit Event Ingestion applies (v5.2 API §8.1)
    Then Event Ingestion reads these SDK limits as the company changes plan:
      | plan       | sdk_requests_per_minute |
      | Free       | 20                      |
      | Starter    | 2000                    |
      | Growth     | 10000                   |
      | Scale      | 50000                   |
      | Enterprise | 50000                   |

@us-1.8.1
@ac-us-1.8.1-3
  Scenario: Only the Owner sees the plan; every other role gets 403
    Then a member of that company with the role "owner" gets 200 from "/api/v1/billing/plan"
    And a member of that company with the role "operator" gets 403 from "/api/v1/billing/plan"
    And a member of that company with the role "viewer" gets 403 from "/api/v1/billing/plan"
    And a member of that company with the role "support" gets 403 from "/api/v1/billing/plan"
