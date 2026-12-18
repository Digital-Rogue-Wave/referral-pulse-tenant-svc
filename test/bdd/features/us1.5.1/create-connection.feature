@create-connection
Feature: The Owner creates a provider Connection and gets its inbound URL (US1.5.1)
  As an Owner
  I can create a Connection (POST /v1/connections) for a billing, payout, gift-card, CRM or automation provider with a
  direction (inbound | outbound | both), write-only credentials and non-secret config, and receive the inbound_url
  /inbound/{provider}/{connection_id} when the direction allows it. Since v5.5 the CRMs and Tremendous are authorised on
  Nango's hosted page, through the connect_link of the answer.

  A fresh tenant per scenario; its members sign in through the real exchange, with their role's tuples in the stand-in
  Keto. Tenant, members and connections are deleted afterwards.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

@us-1.5.1
@ac-us-1.5.1-1
  Scenario: Creation is the Owner's, checked live, and starts pending verification, with each provider's credentials
    When the Owner creates these connections
      | provider  | credentials                                                                 | config                                        |
      | stripe    | {"signing_secret":"whsec_us151_0123456789abcdef"}                           |                                               |
      | chargebee | {"basic_auth_user":"cb-us151","basic_auth_password":"cb-us151-password"}    | {"allowed_ips":["3.209.65.25","3.215.11.205"]} |
      | hubspot   | {}                                                                          | {"portal_id":"123456"}                         |
    Then each creation answered 201 with status pending_verification
    And Keto was asked api_keys:manage for each creation
    And a Chargebee connection keeps its IP allowlist in its config
    When Keto no longer holds api_keys:manage for the Owner
    And the Owner creates a "stripe" connection
    Then that creation is refused with 403 although the Owner's token still lists api_keys:manage

@us-1.5.1
@ac-us-1.5.1-2
  Scenario: No read returns a credential, and only the Owner sees more than which providers are connected
    Given the Owner has created a "stripe" and a "borderless" connection
    And an Analyst, a Campaign Manager and a Support Agent of the tenant have signed in, Keto holding their roles' tuples
    When the Owner lists the connections and retrieves each one
    Then every read answered 200 and none holds a credential, a signing secret or anything encrypted
    When each of them lists the connections and retrieves each one
    Then the Support Agent is refused with 403
    And the Analyst is shown only the id, provider, purpose, direction and status of each connection
    And none of their tokens lists api_keys:manage

@us-1.5.1
@ac-us-1.5.1-3
  Scenario: The provider fixes the direction, and only inbound and both get an inbound URL
    When the Owner creates one connection for each provider
    Then each connection has the direction of the provider matrix, and an inbound URL exactly when it receives callbacks
      | provider   | direction | inbound_url |
      | stripe     | inbound   | yes         |
      | paddle     | inbound   | yes         |
      | chargebee  | inbound   | yes         |
      | paypal     | both      | yes         |
      | tremendous | both      | yes         |
      | borderless | both      | yes         |
      | runa       | both      | yes         |
      | tango      | both      | yes         |
      | hubspot    | both      | yes         |
      | salesforce | both      | yes         |
      | zapier     | outbound  | no          |
    And asking for another direction than the provider's is refused with 400 on direction
