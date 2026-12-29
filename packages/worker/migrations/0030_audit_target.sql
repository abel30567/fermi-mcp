-- Which machine a call was aimed at: the Mac's name for mac_* tools, NULL for every
-- other tool and for rows written before this migration.
ALTER TABLE audit ADD COLUMN target TEXT;
