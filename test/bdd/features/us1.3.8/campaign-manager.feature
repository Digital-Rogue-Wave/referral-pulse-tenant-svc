@campaign-manager
Feature: The Campaign Manager runs the program but holds no money-reversing, terminal or account-level permission (US1.3.8)
  As a Campaign Manager (operator)
  I hold campaigns:read/write/activate/pause/complete, variants, segments, participants:read/write/block/review/ban,
  referrals:read/reject, rewards:read/approve/reject, payouts:read/write/cancel, analytics:read/query and webhooks:read —
  but not clawback, Connections, API keys, users or billing (v5.3 #114: no payouts:confirm; ban and cancel added)

  tenant-service owns the operator's grants (v5.2 Product Spec §4 Permission Catalogue), the internal JWT and the live
  Keto checks; reward-service (payouts, clawback), ai-service (dismiss, ban) and notification-service (webhooks) own the
  routes, which the live run calls. The Campaign Manager signs in through the real exchange, with the operator role's
  tuples in the stand-in Keto.

  Background:
    Given the application is running

@us-1.3.8
@ac-us-1.3.8-1
  Scenario: The Campaign Manager can build and cancel a payout batch, ban a participant, query analytics and read webhooks
    Given a Campaign Manager of a fresh tenant has signed in, Keto holding the operator role's tuples for them
    Then the Campaign Manager's internal JWT carries exactly these permissions
      | permission          |
      | programs:read       |
      | campaigns:read      |
      | campaigns:write     |
      | campaigns:activate  |
      | campaigns:pause     |
      | campaigns:complete  |
      | variants:read       |
      | variants:write      |
      | segments:read       |
      | segments:write      |
      | participants:read   |
      | participants:write  |
      | participants:block  |
      | participants:review |
      | participants:ban    |
      | referrals:read      |
      | referrals:reject    |
      | rewards:read        |
      | rewards:approve     |
      | rewards:reject      |
      | payouts:read        |
      | payouts:write       |
      | payouts:cancel      |
      | feedback:read       |
      | feedback:review     |
      | analytics:read      |
      | analytics:query     |
      | webhooks:read       |
    And Keto, asked live, allows the Campaign Manager payouts:write, payouts:cancel and participants:ban

@us-1.3.8
@ac-us-1.3.8-2
  Scenario: Clawback, API keys, users and the tenant's settings and billing are refused
    Given a Campaign Manager of a fresh tenant has signed in, Keto holding the operator role's tuples for them
    Then the Campaign Manager is refused each of these, in the JWT and live in Keto
      | permission       |
      | rewards:clawback |
      | api_keys:manage  |
      | users:read       |
      | users:manage     |
      | tenant:read      |
      | tenant:settings  |
      | tenant:billing   |
    When the Campaign Manager calls every tenant-service route that requires api_keys:manage, users or tenant
    Then every one of the Campaign Manager's calls is refused with 403

@us-1.3.8
@ac-us-1.3.8-3
  Scenario: The Campaign Manager may dismiss a recommendation (campaigns:write, from the snapshot)
    Given a Campaign Manager of a fresh tenant has signed in, Keto holding the operator role's tuples for them
    Then the Campaign Manager holds campaigns:write in the JWT, a snapshot permission no live check overrides
