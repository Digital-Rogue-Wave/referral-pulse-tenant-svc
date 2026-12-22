# Still to do: tenant-svc

What is missing before production, checked against spec v5.7 on 2026-12-22. Nothing here is started. The decision
numbers are those of `v5-spec-updated/open-items-and-decisions-2026-12-22.md`; the full reasoning is there.

## Security and compliance

- **Encryption keys in KMS.** The keys that encrypt stored secrets and addresses are read from environment variables. The spec
  asks for KMS: wrap each data key with a KMS key and unwrap it at boot.
- **Data-subject receipts of the platform (GDPR).** A request completes on nine service receipts. The `platform` receipt (dead
  letter archive, database backups) is not awaited, because nothing produces it: see the infrastructure repo's `TODO.md`. Add it
  to `src/features/compliance/data-subject-services.ts` when it exists.
- **Operators' own data.** A client's request no longer erases an operator. `/internal/erasures/operators` exists in the services
  and has no caller: call it when a user account is deleted.
- **Kratos second factor.** `AUTH_PLATFORM_SIGN_IN_AAL` is `aal1` locally. Set `aal2` in staging and production, once the email
  code is configured in Kratos.

## Missing features

- **Provider webhooks for forms and lists (API 3.16).** When a campaign names a Mailchimp list, a Typeform or a SurveyMonkey form,
  the platform must create the webhook at the provider. Needs a hand-off from campaign-svc and the creation here, on the
  Connection.
- **Go-live facts of a Connection.** Publish whether a survey response was ever received and whether the email list uses double
  opt-in: campaign-svc needs both for its go-live reasons.
- **`trial_ending`.** This service sends `trial.reminder`; nothing carries it to notification-svc under the name it expects.
  Agree on one name (the spec's), add the SNS filter, consume it there.
- **CRM mapping declares attributes.** The mapping step of a CRM Connection must declare the keys it maps through
  segmentation-svc's `attribute-definitions`.
- **Team invitation link** in the invitation email.
- **Platform admin routes:** `/platform/v1/playbooks` and `/platform/v1/fraud-rules` do not exist (with campaign-svc and
  intelligence-svc as owners of the data).

## Deployment

- **Deployment safety (decision 1).** A push to `main` deploys to production. Wanted: `main` deploys to staging, a version tag
  deploys to production after a manual approval. The unit tests and the BDD suite now run before the deployment,
  whichever branch it is.
- **The Dockerfile cannot build.** It copies `package-lock.json` (the repo has `pnpm-lock.yaml`), a root `migrations` folder and
  `ormconfig.ts`, none of which exist, and runs on Node 20. Rewrite it for pnpm, Node 22 and Prisma: generate the client, and
  ship `src/prisma` and `prisma.config.ts` for the migration job.
- **Helm values.** The files in `deployment/` are templates: sample account ids and domains, missing service URLs and about 90
  variables. The pipeline reads `values-prod.yaml` while the file is `values-production.yaml`, so it is ignored without an
  error, and its default chart path `charts/referral-svc` does not exist.
- **Region.** `deployment/` still names `us-east-1`; the platform runs in `eu-central-1`.
- **`PUT /v1/api-keys/{id}`** is deprecated for `PATCH`: remove it once the dashboard has moved.
- **New Relic EU (decision 3).** The spec names New Relic. Point the existing OpenTelemetry exporter at its EU endpoint and drop
  the Loki transport.
