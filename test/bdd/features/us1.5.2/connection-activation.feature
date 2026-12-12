@connection-lifecycle
Feature: Connection activation (US1.5.2 extensions)
  As the platform
  I want a Connection to turn active only once it is proven, to rotate without downtime and to hand out its credential only on the record
  So that callbacks keep flowing and every use of a credential is traceable

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@extension
  Scenario: The first verified callback activates an inbound connection, once
    Given that company has a "stripe" connection
    When Event Ingestion reports a verified callback for that connection
    Then the response status should be 200
    And that connection is "active" in the database
    And "connection.verified" is in the outbox for that connection
    When Event Ingestion reports a verified callback for that connection
    Then the response status should be 200
    And "connection.verified" is in the outbox for that connection once

@extension
  Scenario: A passing outbound test activates a payout connection
    Given that company has a "borderless" connection
    And Borderless accepts that connection's api key
    When I test that connection
    Then the response status should be 200
    And the test passed
    And that connection is "active" in the database

@extension
  Scenario: Testing a connection without an outbound key is answered, not refused (v5.5 US1.5.9)
    Given that company has a "stripe" connection
    When I test that connection
    Then the response status should be 200
    And the response should contain a "ok" field with value "false"
