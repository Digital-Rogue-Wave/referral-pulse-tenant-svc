@connection-events @fresh-tenant
Feature: The Owner connects as many payout and gift-card providers as needed (US1.5.16)
  As an Owner
  I connect as many cash and gift-card providers as I want, one Connection per provider

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner has a "paypal" connection, pending verification

@us-1.5.16
@ac-us-1.5.16-1
  Scenario: A second Connection to the same provider is refused
    When the Owner connects "paypal"
    Then that is refused with 409 "connection_exists"

@us-1.5.16
@ac-us-1.5.16-2
  Scenario: Another payout provider beside it is accepted
    When the Owner connects "borderless"
    Then that is accepted with 201

@us-1.5.16
@ac-us-1.5.16-3
  Scenario: There is no replaces field
    When the Owner connects "borderless" with the field "replaces"
    Then that is refused with 400 "validation_failed"
