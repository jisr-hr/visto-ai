alter table visto_ai.review_runs add column shadow_code text;
alter table visto_ai.review_runs add column shadow_rule text;
alter table visto_ai.review_runs add column service_version text;
alter table visto_ai.review_runs add column decided_threshold double precision;
alter table visto_ai.review_runs add column decided_threads text;
alter table visto_ai.review_runs add column decided_read text;
alter table visto_ai.review_runs add constraint review_runs_shadow_alone check (shadow_code is null or (not approved and approval_code is null));
alter table visto_ai.review_runs add constraint review_runs_shadow_rule check (shadow_rule is null or shadow_code is not null);
create index review_runs_decided on visto_ai.review_runs (service, owner, repo, published_at, id)
  where published and (approved or approval_code is not null or shadow_code is not null);
