@signup
Feature: A client creates its own account from the website (US1.1.1, v5.3 POST /v1/signup)
  As a prospective client
  I sign up with my work email, a password, my company name and its website — nothing else, and no card —
  so my tenant starts a 14-day trial with me as its Owner, and I verify my email before the first access

  The Kratos registration flow is stood in for (nock); Kratos mails the verification itself. The endpoint answers the
  same 202 whether or not the address already has an account (v5.3 API §2, Product Spec R-ACT-08).

  Background:
    Given the application is running

@us-1.1.1
@ac-us-1.1.1-signup
  Scenario: A new address gets a tenant on a 14-day trial, its Owner and a Kratos registration
    Given Kratos accepts the registration of "ada@acme.test" as a new identity
    When "ada@acme.test" signs up for "Acme Signup" at "https://acme.test"
    Then the response status should be 202
    And Kratos registered "ada@acme.test" with the password and the company traits, and its session was ended
    And the tenant "Acme Signup" is on a 14-day trial with the website "https://acme.test", no billing country, signed up self-service
    And its Owner is "ada@acme.test", bound to the new Kratos identity
    And tenant.created is in the outbox for it, naming its Owner, the website and the self-service source

@us-1.1.1
@ac-us-1.1.1-signup
  Scenario: An address that already has an account gets the same 202 and a sign-in reminder, and nothing is created
    Given Kratos accepts the registration of "bob@acme.test" as a new identity
    And "bob@acme.test" signs up for "Bob Signup" at "https://bob.test"
    When "bob@acme.test" signs up for "Bob Again" at "https://bob.test"
    Then the response status should be 202
    And Kratos was asked to register only once
    And there is no tenant "Bob Again"
    And a sign-in reminder for the Owner "bob@acme.test" is in the outbox, with ids only

@us-1.1.1
@ac-us-1.1.1-signup
  Scenario: An address Kratos already holds with no account here gets the same 202, and nothing is created
    Given Kratos answers that "carol@acme.test" exists already
    When "carol@acme.test" signs up for "Carol Signup" at "https://carol.test"
    Then the response status should be 202
    And there is no tenant "Carol Signup"

@us-1.1.1
@ac-us-1.1.1-signup
  Scenario: A password Kratos refuses is a 400 on password, and an unknown field is refused
    Given Kratos refuses the password of "dan@acme.test" as too short
    When "dan@acme.test" signs up for "Dan Signup" at "https://dan.test"
    Then the response status should be 400
    And the response names the field "password"
    And there is no tenant "Dan Signup"
    When "dan@acme.test" signs up for "Dan Signup" at "https://dan.test" with a billing country "DE"
    Then the response status should be 400

@us-1.1.1
@ac-us-1.1.1-signup
  Scenario: Sign-up is rate-limited per address
    Given Kratos accepts the registration of "eve@acme.test" as a new identity
    And "eve@acme.test" signs up for "Eve Signup" at "https://eve.test"
    When "eve@acme.test" signs up 4 more times
    Then every answer was 202
    When "eve@acme.test" signs up for "Eve Signup" at "https://eve.test"
    Then the response status should be 429
