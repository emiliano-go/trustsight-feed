-- Exact package mentions for history reads and persisted Merkle tree levels
-- for checkpoint proofs, so both paths avoid reparsing payloads or rebuilding
-- a full tree on every request.

CREATE TABLE notification_packages (
    package TEXT NOT NULL,
    slug    TEXT NOT NULL,
    time    INTEGER NOT NULL,
    PRIMARY KEY (package, slug)
);
CREATE INDEX idx_notification_packages_time
    ON notification_packages (package, time DESC, slug);

CREATE TABLE feed_checkpoint_levels (
    checkpoint_id TEXT NOT NULL,
    level         INTEGER NOT NULL,
    hashes_json   TEXT NOT NULL,
    PRIMARY KEY (checkpoint_id, level)
);

INSERT OR IGNORE INTO notification_packages (package, slug, time)
SELECT package, slug, time FROM (
    SELECT DISTINCT CAST(json_extract(j.value, '$.package') AS TEXT) AS package,
           n.slug, n.time
      FROM notifications n, json_each(n.payload, '$.alerts') j
) WHERE typeof(package) = 'text' AND package <> '' AND length(package) <= 255;

INSERT OR IGNORE INTO notification_packages (package, slug, time)
SELECT package, slug, time FROM (
    SELECT DISTINCT CAST(json_extract(j.value, '$.package') AS TEXT) AS package,
           n.slug, n.time
      FROM notifications n, json_each(n.payload, '$.over_threshold') j
) WHERE typeof(package) = 'text' AND package <> '' AND length(package) <= 255;

INSERT OR IGNORE INTO notification_packages (package, slug, time)
SELECT package, slug, time FROM (
    SELECT DISTINCT CAST(json_extract(j.value, '$.package') AS TEXT) AS package,
           n.slug, n.time
      FROM notifications n, json_each(n.payload, '$.refusals') j
) WHERE typeof(package) = 'text' AND package <> '' AND length(package) <= 255;

INSERT OR IGNORE INTO notification_packages (package, slug, time)
SELECT package, slug, time FROM (
    SELECT DISTINCT CAST(json_extract(j.value, '$.package') AS TEXT) AS package,
           n.slug, n.time
      FROM notifications n, json_each(n.payload, '$.ioc_matches') j
) WHERE typeof(package) = 'text' AND package <> '' AND length(package) <= 255;

INSERT OR IGNORE INTO notification_packages (package, slug, time)
SELECT package, slug, time FROM (
    SELECT DISTINCT CAST(m.value AS TEXT) AS package,
           n.slug, n.time
      FROM notifications n,
           json_each(n.payload, '$.campaign_cluster') c,
           json_each(c.value, '$.members') m
     WHERE COALESCE(json_extract(c.value, '$.rule_id'), '') GLOB 'G*'
       AND COALESCE(json_extract(c.value, '$.rule_id'), '') <> 'G006'
       AND json_type(c.value, '$.members') = 'array'
       AND json_array_length(c.value, '$.members') >= 2
) WHERE typeof(package) = 'text' AND package <> '' AND length(package) <= 255;

INSERT OR IGNORE INTO notification_packages (package, slug, time)
SELECT package, slug, time FROM (
    SELECT DISTINCT CAST(m.value AS TEXT) AS package,
           n.slug, n.time
      FROM notifications n,
           json_each(n.payload, '$.impersonation') im,
           json_each(im.value, '$.members') m
) WHERE typeof(package) = 'text' AND package <> '' AND length(package) <= 255;

UPDATE meta SET value = '19' WHERE key = 'schema';
