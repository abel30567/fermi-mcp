-- Allow provider 'colab' on boxes (fermi-mcp#99). SQLite cannot ALTER a CHECK
-- constraint in place, so rebuild boxes preserving all columns, data and the
-- index. cloud_agents.box_id references boxes, so FK checks are deferred to
-- commit, and the rows are re-inserted into the table named `boxes` itself:
-- that clears the violations the DROP raised (a renamed copy would not).
-- Index cloud_agents(box_id) first so DROP TABLE boxes and INSERT INTO boxes
-- do O(log N) FK lookups instead of O(N^2) full table scans of cloud_agents
-- (which exceeds D1's CPU limit [code 7429] on populated databases).
PRAGMA defer_foreign_keys = on;

CREATE INDEX IF NOT EXISTS cloud_agents_box_id ON cloud_agents(box_id);

CREATE TABLE boxes_copy AS SELECT * FROM boxes;

DROP TABLE boxes;

CREATE TABLE boxes (
  box_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'aws'
    CHECK (provider IN ('aws','cloudflare','private','colab')),
  status TEXT NOT NULL DEFAULT 'provisioning'
    CHECK (status IN ('provisioning','online','offline','destroyed')),
  instance_ref TEXT,
  mcp_url TEXT,
  oauth_client_id TEXT,
  region TEXT,
  snapshot_ref TEXT,
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  destroyed_at INTEGER,
  meta TEXT NOT NULL DEFAULT '{}'
);

INSERT INTO boxes (
  box_id, provider, status, instance_ref, mcp_url, oauth_client_id, region,
  snapshot_ref, last_heartbeat_at, created_at, destroyed_at, meta
)
SELECT
  box_id, provider, status, instance_ref, mcp_url, oauth_client_id, region,
  snapshot_ref, last_heartbeat_at, created_at, destroyed_at, meta
FROM boxes_copy;

DROP TABLE boxes_copy;
CREATE INDEX IF NOT EXISTS boxes_status ON boxes(status);
