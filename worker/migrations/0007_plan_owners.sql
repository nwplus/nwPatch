-- Leads who connected their own Claude plan with /hotfix connect, and when its token last changed.
create table plan_owners (
  user text primary key,
  connected_at text not null
);
