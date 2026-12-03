@service-relations
Feature: Service accounts hold only narrow service relations (US1.3.6)
  As a service account (payout-worker, CRM connector, ai-optimizer)
  I hold only narrow service relations: e.g. payouts:confirm@service:payout-worker; service:ai-optimizer holds exactly
  one relation per tenant (variants:write) usable only for a reward delta below auto_approve_below and inside the
  optimisation bounds, each write carrying the recommendation_id

  Service tokens are Hydra client-credentials tokens; tenant-service resolves them to service:{client_id}. Keto is
  stood in for (nock): each service holds only the tuples a scenario gives it. campaign-service owns the bounded
  variant write (its unit tests and the live run cover the bounds); tenant-service writes the relations and keeps
  the audit log.

  Background:
    Given the application is running

@us-1.3.6
@ac-us-1.3.6-1
  Scenario: A service authenticates with client-credentials as service:{name}, and money relations are asked of Keto live
    Given a fresh tenant, and the client-credentials token of "payout-worker"
    And Keto holds for service:payout-worker only the tenant_status.read capability and payouts:confirm on that tenant
    When the service reads the tenant's status
    Then the response status should be 200
    And Keto was asked about subject "service:payout-worker" for that call
    When tenant-service checks payouts:confirm for service:payout-worker on the tenant twice
    Then Keto answered both checks itself, allowed
    And the relations tenant-service writes for services on a tenant are exactly
      | tuple                                         |
      | payouts:<tenant>#confirm@service:payout-worker |
      | variants:<tenant>#write@service:ai-optimizer   |

@us-1.3.6
@ac-us-1.3.6-2
  Scenario: A service calling outside its relation set is refused
    Given a fresh tenant, and the client-credentials token of "payout-worker"
    And Keto holds for service:payout-worker only payouts:confirm on that tenant
    When the service reads the tenant's status
    Then the response status should be 403
    When the service lists the tenant's users
    Then the response status should be 403
    When the service reads the tenant's entitlements
    Then the response status should be 403

@us-1.3.6
@ac-us-1.3.6-3
  Scenario: The ai-optimizer's variant change is audit-logged with its recommendation, and so is an operator's reversal
    Given a fresh tenant, and the client-credentials token of "ai-optimizer"
    When campaign-service sends the audit record of service:ai-optimizer changing a variant's reward from 2500 to 2700 under recommendation "rec_us136"
    And campaign-service sends the audit record of an operator changing that variant's reward back from 2700 to 2500
    Then the tenant's audit log holds, for that variant
      | actor                | action          | reason                  | before                                   | after                                                                         |
      | service:ai-optimizer | variant.updated | recommendation rec_us136 | {"participantReward":{"value":2500}} | {"participantReward":{"value":2700},"config_version":2,"recommendation_id":"rec_us136"} |
      | user:<operator>      | variant.updated |                         | {"participantReward":{"value":2700}} | {"participantReward":{"value":2500},"config_version":3}                       |
