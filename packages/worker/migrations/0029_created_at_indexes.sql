-- Fleet list, month sum and box list without a full table scan (#116): cloud_agents rows
-- hold whole prompts, so a scan reads over 1 GB. cost_usd is in the index so that the
-- month sum does not read the rows. Way back: DROP INDEX for both; nothing depends on them.
CREATE INDEX cloud_agents_created ON cloud_agents(created_at, cost_usd);
CREATE INDEX boxes_created ON boxes(created_at);
