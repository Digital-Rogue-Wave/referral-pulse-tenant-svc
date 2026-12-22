@permission-enforcement
Feature: The permission catalogue is enforced — snapshot for coarse checks, live Keto for risky ones (US1.3.2)
  As the platform
  I enforce the thirteen-namespace permission catalogue per role: coarse checks from the JWT snapshot, live Keto checks
  for money-moving, key-managing, ban and object-scoped actions

  Keto is stood in for (nock): the Owner's answers come from the Owner role's tuples, and a step removes one. The
  decision cache is the real Redis. The internal JWT is minted by tenant-service's own exchange.

  Background:
    Given the application is running

@us-1.3.2
@ac-us-1.3.2-1
  Scenario: Every route declares its namespace:relation, and the catalogue fixes each one's mode
    Then every tenant-service route declares a catalogue permission, a service capability, the platform-admin gate or public access, except these self-scoped routes
      | method | path                           |
      | GET    | /v1/users/me                   |
      | GET    | /v1/me/notification-preferences |
      | PUT    | /v1/me/notification-preferences |
      | DELETE | /v1/me/notification-preferences |
      | GET    | /v1/currencies                 |
      | POST   | /v1/invitations/public/:token/accept |
      | POST   | /v1/tenants                    |
    And the catalogue holds exactly these namespaces and relations
      | namespace    | relations                               |
      | programs     | read write                              |
      | campaigns    | read write activate pause complete      |
      | variants     | read write                              |
      | segments     | read write delete                       |
      | participants | read write block review ban note        |
      | referrals    | read reject                             |
      | rewards      | read approve reject clawback adjust resend_email |
      | payouts      | read write cancel                       |
      | feedback     | read review                             |
      | analytics    | read query                              |
      | webhooks     | read write delete                       |
      | api_keys     | manage                                  |
      | users        | read manage                             |
      | tenant       | read settings billing                   |
    And exactly these permissions are checked live, every other one from the JWT snapshot
      | permission           |
      | rewards:approve      |
      | rewards:reject       |
      | rewards:clawback     |
      | rewards:adjust       |
      | rewards:resend_email |
      | payouts:write        |
      | payouts:cancel       |
      | api_keys:manage      |
      | participants:ban     |
      | participants:note    |
      | users:manage         |
      | tenant:settings      |
      | tenant:billing       |

@us-1.3.2
@ac-us-1.3.2-2
  Scenario: A live-checked action is refused immediately after its tuple is removed, whatever the decision cache holds
    Given the Owner of a fresh tenant has signed in, Keto holding the Owner role's tuples for them
    And the gateway has exchanged their Hydra access token for an internal JWT carrying "api_keys:manage"
    When the Owner lists the tenant's API keys with that internal JWT
    Then the response status should be 200
    Given Keto no longer holds the Owner's "api_keys:manage" tuple, while the decision cache still says "allow"
    When the Owner lists the tenant's API keys with the same internal JWT
    Then the response status should be 403
    And Keto was asked "api_keys:manage" for that call

@us-1.3.2
@ac-us-1.3.2-3
  Scenario: A snapshot-checked action keeps working until the JWT expires
    Given the Owner of a fresh tenant has signed in, Keto holding the Owner role's tuples for them
    And the gateway has exchanged their Hydra access token for an internal JWT carrying "users:read"
    Then that internal JWT expires at most 15 minutes after it was issued
    Given Keto no longer holds the Owner's "users:read" tuple
    When the Owner lists the tenant's users with the same internal JWT
    Then the response status should be 200
    And Keto was not asked "users:read" for that call
