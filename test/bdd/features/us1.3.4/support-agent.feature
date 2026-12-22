@support-agent
Feature: The Support Agent's only writes are three live-checked, reason-mandatory, audited ones (US1.3.4)
  As a Support Agent
  my only writes are rewards:adjust (Pending/Held rewards), rewards:resend_email and participants:note — each
  live-checked, reason-mandatory and audit-logged; I can never approve, reject, claw back, pay out, block or unsuspend

  tenant-service owns the Support Agent's grants, the live checks and the audit log; reward-service and workflow-service
  own the three routes (their unit tests and the live run cover the reason and the Pending/Held rule). The Support
  Agent signs in through the real exchange, with the support role's tuples in the stand-in Keto. The audit records are
  handed to the real AuditSinkConsumer in exactly the shape reward-service and workflow-service send them.

  Background:
    Given the application is running

@us-1.3.4
@ac-us-1.3.4-1
  Scenario: The Support Agent's three writes are its only writes, and each is decided by Keto when used
    Given a Support Agent of a fresh tenant has signed in, Keto holding the support role's tuples for them
    Then the Support Agent's internal JWT carries exactly these permissions
      | permission           |
      | participants:read    |
      | participants:note    |
      | referrals:read       |
      | rewards:read         |
      | rewards:adjust       |
      | rewards:resend_email |
      | payouts:read         |
      | feedback:read        |
      | analytics:read       |
    And its only writes are rewards:adjust, rewards:resend_email and participants:note, each checked live
    When Keto no longer holds those three tuples for the Support Agent
    Then the Support Agent is refused rewards:adjust, rewards:resend_email and participants:note at once

@us-1.3.4
@ac-us-1.3.4-2
  Scenario: The Support Agent can never approve, reject, claw back, pay out, block or unblock
    Given a Support Agent of a fresh tenant has signed in, Keto holding the support role's tuples for them
    Then the Support Agent is refused each of these, in the JWT and live in Keto
      | permission         |
      | rewards:approve    |
      | rewards:reject     |
      | rewards:clawback   |
      | payouts:write      |
      | payouts:cancel     |
      | participants:block |
      | participants:ban   |

@us-1.3.4
@ac-us-1.3.4-3
  Scenario: Each Support write lands in the audit log with its actor, reason and before/after
    Given a Support Agent of a fresh tenant has signed in, Keto holding the support role's tuples for them
    When reward-service sends the audit record of the Support Agent adjusting a reward from 20 to 15 EUR because "goodwill, ticket 4812"
    And reward-service sends the audit record of the Support Agent resending a reward's paid email because "customer lost it"
    And workflow-service sends the audit record of the Support Agent adding a note to a participant because "ticket 4813"
    Then audit_log holds these entries by the Support Agent
      | action                 | target_type | reason                | before                               | after                                |
      | reward.adjusted        | reward      | goodwill, ticket 4812 | {"amount":20,"currency":"EUR"}       | {"amount":15,"currency":"EUR"}       |
      | reward.email_resent    | reward      | customer lost it      | {"email":"paid","resends_today":0}   | {"email":"paid","resends_today":1}   |
      | participant.note_added | participant | ticket 4813           |                                      | {"note_id":"<the note>"}             |
