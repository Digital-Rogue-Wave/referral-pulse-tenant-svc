@data-subject-request
Feature: The Owner submits a data-subject request of every type (US12.2.1, v5.7 API §3.15)
  As an Owner
  I want to submit access, portability and erasure requests for a person
  So that each one is executed within a month and kept as proof

  Background:
    Given the application is running
    And a company has signed itself up for billing
    And I am that billing company's Owner

@us-12.2.1
@ac-us-12.2.1-1
@evidence-partial
  Scenario Outline: The <type> request is accepted with a receipt expected from every store
    When I submit a "<type>" data-subject request
    Then the response status should be 201
    And the request is answered as "<type>", "in_progress", due one month after the person asked
    And every service that holds personal data reads "pending"
    And the stored request names the person only by hash
    And "data_subject_request.requested" is in the outbox for that request
    And the request is in the company's list

    Examples:
      | type        |
      | access      |
      | portability |
      | erasure     |

@us-12.2.1
  Scenario: A request that names nobody is refused
    When I send a POST request to "/api/v1/data-subject-requests" with body:
      """
      { "type": "erasure", "subject": { "email": null } }
      """
    Then the response status should be 400
