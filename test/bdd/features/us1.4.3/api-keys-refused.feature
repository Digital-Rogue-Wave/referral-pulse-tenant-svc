@api-keys-refused
Feature: An API key reaches event ingestion and the SDK only (US1.4.3)
  As the platform
  I refuse any API key on a CRUD, reward, payout or analytics endpoint (403 authorization_error)

  The gateway exchange is where an API key meets the route it is headed for (Traefik's X-Forwarded-Uri); it refuses
  every route outside /v1/events, /v1/events/batch and /v1/sdk/*, and each service's guard refuses an API-key token
  as well. A publishable key on /v1/events/batch is Event Ingestion's refusal (event-service tests and the live run).
  A fresh tenant per scenario, with one secret and one publishable key.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "secret" key labelled "Backend"
    And the Owner creates a "publishable" key labelled "Website"

@us-1.4.3
@ac-us-1.4.3-1
  Scenario: Both keys are refused on every resource outside ingestion, at the gateway and by the service itself
    When the gateway exchanges each key for these routes
      | method | route                                |
      | GET    | /api/v1/users                        |
      | POST   | /api/v1/api-keys                     |
      | GET    | /api/v1/billing/plan                 |
      | POST   | /api/v1/campaigns                    |
      | PUT    | /api/v1/campaign-variants/v1         |
      | GET    | /api/v1/segments                     |
      | POST   | /api/v1/participants                 |
      | GET    | /api/v1/referrals                    |
      | POST   | /api/v1/rewards/r1/approve           |
      | POST   | /api/v1/payouts                      |
      | PUT    | /api/v1/payouts/p1/confirm           |
      | GET    | /api/v1/analytics/kpis               |
      | POST   | /api/v1/analytics/query              |
      | GET    | /api/v1/notifications                |
      | POST   | /api/v1/recommendations/r1/dismiss   |
      | GET    | /api/v1/eventsx                      |
    Then every one of those exchanges is refused with 403
    When the gateway exchanges each key for these routes
      | method | route                                |
      | POST   | /api/v1/events                       |
      | POST   | /api/v1/events/batch                 |
      | GET    | /api/v1/sdk/widget-config?campaign=c |
      | GET    | /api/v1/sdk/resolve-link             |
    Then every one of those exchanges answers 200 with an api_key token for the key
    When each key's api_key token calls every route of tenant-service that is not public
    Then every one of those calls is refused with 403 by tenant-service's own guard

@us-1.4.3
@ac-us-1.4.3-2
  Scenario: The refusal is the typed authorization_error and points at the dashboard token
    When the gateway exchanges the "secret" key for "GET /api/v1/rewards"
    Then the answer is 403 with the typed error model, code authorization_error, a doc_url and a request_id
    And its message names the routes a key may reach and asks for an OAuth2 dashboard access token instead

@us-1.4.3
@ac-us-1.4.3-3
  Scenario: The refusal is logged with the key's last four characters only
    When the gateway exchanges the "publishable" key for "POST /api/v1/campaigns"
    Then tenant-service logged the refusal with the key's last four characters, its type, the tenant and the path
    And no log line holds more of the key than its last four characters
