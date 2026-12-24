@us-8.3.6
Feature: US8.3.6 The acknowledgement of the lawful-contact notice is kept as proof in the consent registry
  Event Ingestion publishes consent.recorded of purpose program_terms (R-PRT-02); the registry keeps it append-only, with
  the version of the wording the participant accepted.

  Background:
    Given the application is running

  @ac-us-8.3.6-2
  Scenario: An acknowledgement is stored once per signal, and a new wording is a new row
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    When Event Ingestion reports that a participant acknowledged "de-2026-11", twice for the same signal
    And Event Ingestion reports that the participant acknowledged "de-2027-01"
    Then the consent registry holds their acknowledgements of "de-2026-11, de-2027-01", from the widget
