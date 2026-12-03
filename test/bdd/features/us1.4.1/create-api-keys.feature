@create-api-keys
Feature: The Owner creates a secret or a publishable key, shown once and stored only as a hash (US1.4.1)
  As an Owner
  I can create a secret key (rai_live_) or a publishable key (rai_pub_) with a label; the full value is shown once and
  stored only as a hash

  A fresh tenant per scenario; its Owner signs in through the real exchange, with the owner role's tuples in the
  stand-in Keto. Tenant, member, keys and outbox rows are deleted afterwards.

  Background:
    Given the application is running

@us-1.4.1
@ac-us-1.4.1-1
  Scenario: The clear value is in the creation response only; later reads show its last four characters
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    When the Owner creates a "secret" key labelled "Backend"
    And the Owner creates a "publishable" key labelled "Website"
    Then each creation answered 201 with the full key, rai_live_ for the secret key and rai_pub_ for the publishable one
    And reading each key, alone or in the list, shows its label and the last four characters of the key, never the key

@us-1.4.1
@ac-us-1.4.1-2
  Scenario: Storage holds the SHA-256 of the key, never the key, and api_key.created is emitted
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    When the Owner creates a "secret" key labelled "Backend"
    Then the stored key_hash is the SHA-256 of the full key and key_prefix its last four characters
    And the full key appears in no column of the key's row, of the tenant's outbox or of its audit log
    And api_key.created was emitted with the key's id, type, last four characters and the Owner as actor

@us-1.4.1
@ac-us-1.4.1-3
  Scenario: Creation is decided by Keto at the moment of use, not by the token
    Given the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them
    When Keto no longer holds api_keys:manage for the Owner
    And the Owner creates a "secret" key labelled "Backend"
    Then the creation is refused with 403 although the Owner's token still lists api_keys:manage
    And no key was stored for the tenant
    When Keto holds api_keys:manage for the Owner again
    And the Owner creates a "secret" key labelled "Backend"
    Then the creation answered 201 and Keto was asked api_keys:manage for each of the two attempts
