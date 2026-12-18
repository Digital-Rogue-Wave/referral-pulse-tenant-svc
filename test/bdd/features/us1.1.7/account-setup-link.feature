@tenant-provisioning
Feature: The Owner of a tenant a Super Admin created sets a password by link (US1.1.7)
  As the Owner of a tenant a Super Admin created for me
  I receive an account-setup link, set my own password and land on the empty Overview; I am never sent a team invitation

  Kratos is stood in for (nock). The link is a Kratos recovery link; opening it and setting the password is Kratos' own
  flow, and the address is created verified because only its holder can open the link. The email itself is
  notification-service's.

  Background:
    Given the application is running
    And I am signed in as a Super Admin

@us-1.1.7
@ac-us-1.1.7-1
  Scenario: Creating the tenant sends its Owner a setup link valid 7 days, and no invitation
    When I create the tenant "Acme Setup" in "DE" for the owner "owner-setup@acme.com"
    Then the response status should be 201
    And the new tenant has exactly one user: the active "owner" "owner-setup@acme.com", with an identity in Kratos
    And Kratos made 1 setup link of 7 days for "owner-setup@acme.com", each queued as an account-setup email
    And the response names the Owner "owner-setup@acme.com", whose link ends in 7 days, and holds no link and no secret

@us-1.1.7
@ac-us-1.1.7-2
  Scenario: A Super Admin sends a new link
    Given I create the tenant "Acme Resend" in "DE" for the owner "owner-resend@acme.com"
    When I resend the setup link of the new tenant
    Then the response status should be 200
    And Kratos made 2 setup links of 7 days for "owner-resend@acme.com", each queued as an account-setup email

@us-1.1.7
@ac-us-1.1.7-3
  Scenario: An email that already has an account is refused
    Given I create the tenant "Acme First" in "DE" for the owner "owner-taken@acme.com"
    When I create the tenant "Acme Second" in "DE" for the owner "owner-taken@acme.com"
    Then the response status should be 409
    And the error code is "owner_email_in_use"
