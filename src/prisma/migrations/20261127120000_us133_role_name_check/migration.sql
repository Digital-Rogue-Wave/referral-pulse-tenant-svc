-- US1.3.3 / v5.2 DB Model §3 `roles`: name CHECK in ('owner','operator','viewer','support') — the four roles are the
-- only ones (Product Spec R-ACT-01, R-ACT-03: no separate Viewer role). users.role mirrors the member's one role, so it
-- gets the same CHECK: no path, the API or a direct write, can create or assign a fifth role.

ALTER TABLE "roles" ADD CONSTRAINT "roles_name_check" CHECK ("name" IN ('owner', 'operator', 'viewer', 'support'));

ALTER TABLE "users" ADD CONSTRAINT "users_role_check" CHECK ("role" IN ('owner', 'operator', 'viewer', 'support'));
