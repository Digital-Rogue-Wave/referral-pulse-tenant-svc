-- v5.7 API §3.16: the webhooks this service creates itself on the forms and lists the campaigns name.
ALTER TABLE "connections" ADD COLUMN "sources" JSONB NOT NULL DEFAULT '{}';
