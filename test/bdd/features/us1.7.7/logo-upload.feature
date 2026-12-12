@owner-settings @logo-upload
Feature: The Owner uploads the logo from Program settings (US1.7.7)
  As an Owner
  I upload my logo from Program settings

  A fresh signed-up company per scenario; the file goes to the real bucket of LocalStack.

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-1.7.7
@ac-us-1.7.7-1
  Scenario: The upload URL lasts 5 minutes and takes PNG, SVG or JPEG up to 1 MB
    When I ask to upload a "image/png" logo of 2048 bytes
    Then the response status should be 200
    And I get an upload URL valid 5 minutes and the address the logo will have
    And that URL is signed for this file type and size only
    When I ask to upload a "image/jpeg" logo of 1048576 bytes
    Then the response status should be 200
    When I ask to upload a "image/gif" logo of 2048 bytes
    Then the response status should be 400
    When I ask to upload a "image/png" logo of 1048577 bytes
    Then the response status should be 400

@us-1.7.7
@ac-us-1.7.7-2
@ac-us-1.7.7-3
  Scenario: An uploaded SVG becomes the logo, sanitised
    When I ask to upload a "image/svg+xml" logo of 115 bytes
    And I set that address as my logo
    Then the response status should be 400
    When I upload this SVG there:
      """
      <svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script><circle cx="5" cy="5" r="5"/></svg>
      """
    And I set that address as my logo
    Then the response status should be 200
    And the published logo is the drawing without its script
