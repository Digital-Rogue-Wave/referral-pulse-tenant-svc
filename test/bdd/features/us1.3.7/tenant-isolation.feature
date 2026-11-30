@tenant-isolation
Feature: Every request resolves to one tenant; another tenant's resource is a 404 (US1.3.7)
  As the platform
  every authentication resolves to a tenant_id; a resource from another tenant returns 404, never 403; every database
  access goes through the tenant-aware layer

  Two fresh tenants per scenario; tenant A holds one resource of each kind tenant-service serves by id. Keto is stood
  in for (nock) and allows by default, so a refusal can only come from tenant isolation.

  Background:
    Given the application is running

@us-1.3.7
@ac-us-1.3.7-1
  Scenario: A request without tenant context is refused by the guards, before its handler runs
    Given a signed-in identity that belongs to no tenant
    When it calls every tenant-scoped route of tenant-service
    Then every call is refused with 401 or 403 by an authentication or authorization error

@us-1.3.7
@ac-us-1.3.7-2
  Scenario: Every resource of another tenant answers 404, never 403, and stays as it was
    Given tenant A with a member, an invitation, an API key, a connection, a data-subject request and a file
    And the Owner of tenant B
    When the Owner of tenant B calls each of tenant A's resources by its id
      | method | path                               | body              |
      | GET    | /api/v1/users/:member              |                   |
      | PUT    | /api/v1/users/:member/roles        | {"role":"viewer"} |
      | POST   | /api/v1/users/:member/disable      |                   |
      | POST   | /api/v1/users/:member/enable       |                   |
      | DELETE | /api/v1/users/:member              |                   |
      | POST   | /api/v1/invitations/:invitation/resend |               |
      | DELETE | /api/v1/invitations/:invitation    |                   |
      | GET    | /api/v1/api-keys/:apiKey           |                   |
      | PUT    | /api/v1/api-keys/:apiKey           | {"label":"taken"} |
      | POST   | /api/v1/api-keys/:apiKey/rotate    |                   |
      | DELETE | /api/v1/api-keys/:apiKey           |                   |
      | GET    | /api/v1/connections/:connection    |                   |
      | POST   | /api/v1/connections/:connection/rotate |               |
      | DELETE | /api/v1/connections/:connection    |                   |
      | GET    | /api/v1/data-subject-requests/:dsr |                   |
      | GET    | /api/v1/files/:file                |                   |
      | DELETE | /api/v1/files/:file                |                   |
    Then every call answers 404
    And tenant A's resources are unchanged

@us-1.3.7
@ac-us-1.3.7-3
  Scenario: Redis keys of a tenant's data are prefixed with the tenant
    Given a member of a fresh tenant has signed in through the exchange
    When the member lists the tenant's users
    Then every Redis key that names the tenant or the member starts with the tenant prefix, except the exchange cache keyed by the credential's hash
