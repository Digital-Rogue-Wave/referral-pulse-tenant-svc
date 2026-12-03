@row-level-security
Feature: Row-level security keeps every tenant's rows apart in the database (US1.3.9)
  As the platform
  every PostgreSQL table carries row-level security as defence in depth: a connection sets SET LOCAL app.tenant_id per
  transaction and a policy restricts every row to that tenant, so an application bug cannot read another tenant's rows

  tenant-service's own database (v5.2 DB Model §0.8). The catalogue checks read pg_catalog through the privileged
  fixtures connection; the isolation checks use a plain connection as the application role, which sets no tenant.
  The other eight services carry the same checks in their own database e2e suites.

  Background:
    Given the application is running

@us-1.3.9
@ac-us-1.3.9-1
  Scenario: Every tenant-scoped table has a forced tenant policy, for an application role that cannot bypass it
    Then every table with a tenant_id column has row-level security enabled and forced
    And each of them has the tenant_isolation policy
    And each table whose tenant_id may be null also has the platform_rows_read policy, for reads only
    And the application connection is neither a superuser nor allowed to bypass row-level security

@us-1.3.9
@ac-us-1.3.9-2
  Scenario: Without app.tenant_id, the application role reads no tenant row from any table
    Then a query on every tenant-scoped table without a tenant setting returns only the platform rows, never a tenant's

@us-1.3.9
@ac-us-1.3.9-3
  Scenario: The migration check names a new tenant-scoped table that has no policy, and passes once it has one
    Given a new table with a tenant_id column is created without row-level security
    Then the migration check names that table as unprotected
    When the table's row-level security is enabled and forced with the tenant_isolation policy
    Then the migration check finds no unprotected table

@extension
  Scenario: A query that forgets the tenant filter still only returns its own tenant's rows
    Given two companies have signed up
    When the first company's request lists users with no tenant filter
    Then every row returned belongs to the first company
    And the second company's users are not among them
