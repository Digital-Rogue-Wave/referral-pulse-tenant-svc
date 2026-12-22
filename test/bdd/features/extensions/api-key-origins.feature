@create-api-keys @api-key-origins
Feature: A publishable key carries its allowed origins and the widget's first load (v5.3 API §3.4, Event Model sdk.script_loaded)
  As an Owner
  I can restrict a publishable key to the origins my site is served from, and see when the widget first loaded and
  from where; a secret key never takes origins

  A fresh tenant per scenario; its Owner signs in through the real exchange. Rows are deleted afterwards.

  Background:
    Given the application is running

  Scenario: The Owner sets allowed origins on a publishable key and the exchanged token carries them
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "publishable" key labelled "Website"
    When the Owner sets the allowed origins of that key to "https://shop.example.com"
    Then the update answered 200 with allowed_origins "https://shop.example.com", no first load and no origins seen
    And api_key.updated was audited for that key, by the Owner
    And exchanging that key gives a token whose allowed_origins is "https://shop.example.com"

  Scenario: A secret key refuses allowed origins
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "secret" key labelled "Backend"
    When the Owner sets the allowed origins of that key to "https://shop.example.com"
    Then the update is refused with 422 "origins_not_applicable"

  Scenario: The widget's first load is recorded from sdk.script_loaded and kept
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    And the Owner creates a "publishable" key labelled "Website"
    When Event Ingestion reports sdk.script_loaded for that key from "https://shop.example.com" at "2026-12-07T10:00:00.000Z"
    And Event Ingestion reports sdk.script_loaded for that key from "https://www.example.com" at "2026-12-08T10:00:00.000Z"
    Then reading that key shows first_loaded_at "2026-12-07T10:00:00.000Z" and origins "https://www.example.com"
