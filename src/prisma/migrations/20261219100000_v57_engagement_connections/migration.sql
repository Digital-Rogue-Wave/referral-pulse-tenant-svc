-- v5.7 API §3.16: Pipedrive (CRM), the survey tools (Feedback Pulse) and the email platforms (Newsletter Pulse).
ALTER TABLE "connections" DROP CONSTRAINT "connections_provider_check";
ALTER TABLE "connections" ADD CONSTRAINT "connections_provider_check" CHECK (
    "provider" IN ('stripe', 'paddle', 'chargebee', 'paypal', 'tremendous', 'borderless', 'runa', 'tango', 'hubspot', 'pipedrive',
                   'salesforce', 'zapier', 'typeform', 'surveymonkey', 'tally', 'kit', 'mailchimp', 'mailerlite')
    OR ("provider" IN ('crm', 'wise') AND "status" = 'revoked')
);

ALTER TABLE "connections" DROP CONSTRAINT "connections_purpose_check";
ALTER TABLE "connections" ADD CONSTRAINT "connections_purpose_check"
    CHECK ("purpose" IN ('billing', 'payout', 'gift_card', 'crm', 'automation', 'survey', 'email_platform'));
