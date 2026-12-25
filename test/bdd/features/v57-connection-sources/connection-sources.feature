@connection-events @fresh-tenant
Feature: The platform creates the provider's webhook on the form or list a campaign names (v5.7 API 3.16)
  As an Owner
  I connect my survey tool or email platform once, and never copy a webhook address

  Typeform and Mailchimp are called through Nango (stood in for). campaign-service names the form or list.

  Background:
    Given the application is running
    And the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them

  Scenario: A Typeform form gets one signed webhook, and Event Ingestion its secret
    Given the Owner has a "typeform" connection, pending verification
    And the Owner has authorised the connection on the connect link's page, and tested it
    When campaign-service prepares "aBc123" twice
    Then it is available with the survey link "https://acme.typeform.com/to/aBc123#refrev_ref="
    And one webhook was created at the provider, sending to the connection's receiver
    And Event Ingestion resolves the connection with the secret of that webhook
    And connection.rotated was emitted once for it, without the secret

  Scenario Outline: A Mailchimp list says whether double opt-in is on
    Given the Owner has a "mailchimp" connection, pending verification
    And the Owner has authorised the connection on the connect link's page, and tested it
    When campaign-service prepares "<list>" twice
    Then its double opt-in is <double_opt_in>
    And one webhook was created at the provider, sending to the connection's receiver

    Examples:
      | list      | double_opt_in |
      | confirmed | true          |
      | single    | false         |

  Scenario: The first response of a form is remembered
    Given the Owner has a "typeform" connection, pending verification
    And the Owner has authorised the connection on the connect link's page, and tested it
    When campaign-service prepares "aBc123" twice
    Then no response has been received yet
    When Event Ingestion reports the first response of "aBc123"
    And campaign-service prepares "aBc123" twice
    Then a response has been received

  Scenario: A campaign cannot reach the connection of another tenant
    Given the Owner has a "typeform" connection, pending verification
    When campaign-service prepares "aBc123" for another tenant
    Then the connection is unknown
