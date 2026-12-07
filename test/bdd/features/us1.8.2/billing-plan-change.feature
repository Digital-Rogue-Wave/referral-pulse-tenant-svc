@billing-plan-change
Feature: The Owner changes the plan through a Stripe subscription (US1.8.2)
  As an Owner
  I want to start my subscription at checkout and change it on Stripe-hosted pages only
  So that I pay for exactly one plan, and my access follows what I paid

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.8.2
@ac-us-1.8.2-1
  Scenario: The Owner opens a fresh Stripe-hosted portal; card data never touches the dashboard
    Given that company has a live "grow" subscription
    When I open the billing portal twice
    Then each time I get a new Stripe-hosted portal URL that no cache may keep
    And only the Owner may open the portal: "operator", "viewer" and "support" get 403
    When I send a POST request to "/api/v1/billing/payment-methods" with that token
    Then the response status should be 404
    When I send a GET request to "/api/v1/billing/payment-methods" with that token
    Then the response status should be 404
    And no table of tenant-service has a card data column

@us-1.8.2
@ac-us-1.8.2-2
  Scenario: tenants.plan and the Stripe references follow the platform's Stripe Billing subscription webhooks
    When Stripe reports that company's "grow" checkout completed
    Then that company's tenant row is on plan "grow" with its Stripe customer and subscription
    When Stripe reports that company's subscription moved to "scale"
    Then that company's tenant row is on plan "scale" with its Stripe customer and subscription
    When Stripe reports that company's subscription ended
    Then that company's tenant row is on plan "trial" with its Stripe customer and no subscription
    And that company's plan-state changes in the outbox are:
      | plan  | plan_state | previous_state | reason       |
      | grow  | ok         | ok             | plan_changed |
      | scale | ok         | ok             | plan_changed |
      | trial | ok         | ok             | plan_changed |

@extension
  Scenario: A trial that expired without a card is locked, and the card taken at checkout lifts the lock (v5.3 R-ACT-09)
    Given that company's trial expired without a card
    When I send a GET request to "/api/v1/users" with that token
    Then the response status should be 402
    And the error code is "trial_expired"
    When I send a POST request to "/api/v1/api-keys" with body:
      """
      { "name": "locked", "type": "secret" }
      """
    Then the response status should be 402
    When I send a GET request to "/api/v1/users/me" with that token
    Then the response status should be 200
    When I send a GET request to "/api/v1/tenant" with that token
    Then the response status should be 200
    When I send a GET request to "/api/v1/billing/plan" with that token
    Then the response status should be 200
    And the plan state is "trial_locked"
    When Stripe reports that company's "grow" checkout completed
    And I send a GET request to "/api/v1/billing/plan" with that token
    Then the plan state is "ok"
    And a card is on file
    When I send a GET request to "/api/v1/users" with that token
    Then the response status should be 200
    And that company's plan-state changes in the outbox are:
      | plan  | plan_state   | previous_state | reason        |
      | trial | trial_locked | ok             | trial_expired |
      | grow  | ok           | trial_locked   | card_on_file  |

@us-1.8.2
@ac-us-1.8.2-3
  Scenario: The portal does not offer a plan whose referral ARR cap the company has reached, and its headline says why (v5.3 R-ACT-10)
    Given that company has a live "grow" subscription
    When I send a POST request to "/api/v1/billing/portal-session" with that token
    Then the response status should be 200
    And the portal offers "grow, scale" with no headline
    Given analytics reports a referral ARR of 5000000 for that company computed at "2026-12-06T02:00:00Z"
    When I send a POST request to "/api/v1/billing/portal-session" with that token
    Then the response status should be 200
    And the portal offers "scale" with the headline "grow is below your referral ARR"

@extension
  Scenario: A company that already pays cannot open a second subscription (F2)
    Given that company has a live "grow" subscription
    When I send a POST request to "/api/v1/billing/subscription/checkout" with body:
      """
      { "plan": "scale" }
      """
    Then the response status should be 409
    And the error code is "state_conflict"

@extension
  Scenario: The trial is not sold, and Enterprise is sold by sales (F2, F6)
    When I send a POST request to "/api/v1/billing/subscription/checkout" with body:
      """
      { "plan": "trial" }
      """
    Then the response status should be 400
    When I send a POST request to "/api/v1/billing/subscription/checkout" with body:
      """
      { "plan": "enterprise" }
      """
    Then the response status should be 400

@extension
  Scenario: A plan changed in Stripe's portal reaches the company when Stripe confirms it (F10)
    Given that company has a live "grow" subscription
    When Stripe reports that company's subscription moved to "scale"
    Then that company's billing is on plan "scale" with status "active"

@extension
  Scenario: Plan changes happen in Stripe's portal only: the plan-change routes are gone (v5.2 API)
    When I send a POST request to "/api/v1/billing/subscription/upgrade/preview" with body:
      """
      { "targetPlan": "scale" }
      """
    Then the response status should be 404
    When I send a POST request to "/api/v1/billing/subscription/upgrade" with body:
      """
      { "targetPlan": "scale" }
      """
    Then the response status should be 404
    When I send a POST request to "/api/v1/billing/subscription/downgrade" with body:
      """
      { "targetPlan": "grow" }
      """
    Then the response status should be 404
    When I send a POST request to "/api/v1/billing/subscription/downgrade/cancel" with that token
    Then the response status should be 404
    When I send a POST request to "/api/v1/billing/subscription/cancel" with that token
    Then the response status should be 404
    When I send a POST request to "/api/v1/billing/subscription/reactivate" with that token
    Then the response status should be 404

@extension
  Scenario: Paying a late invoice in Stripe's current shape restores the company (F1)
    Given that company has a live "grow" subscription
    And that company's payments are "past_due"
    When Stripe delivers that company's paid invoice in its current shape
    Then that company's payments are back to "active"

@extension
  Scenario: When the subscription ends, the company is back on the trial plan and owes nothing, and the trail says so (F4, F9)
    Given that company has a live "grow" subscription
    And that company's payments are "past_due"
    When Stripe reports that company's subscription ended
    Then that company's billing is on plan "trial" with status "canceled"
    And that company's payments are back to "active"
    And the end of the subscription is audit-logged with the system as actor
