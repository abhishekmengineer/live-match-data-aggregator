-- seed.sql — the default match and how each provider's match id maps to it.
-- Applied on every startup after migrations. Idempotent: ON CONFLICT DO NOTHING
-- means re-running never duplicates rows and never overwrites existing ones.
--
-- To add a match: add rows here (or INSERT them directly) — no code change.

INSERT INTO matches (id, name, start_time) VALUES
  ('m-1001', 'Northern Strikers vs Southern Kings', '2026-10-22T13:30:00Z')
ON CONFLICT (id) DO NOTHING;

INSERT INTO provider_matches (provider, provider_match_id, match_id) VALUES
  ('provider-a', 'a-match-1001', 'm-1001'),
  ('provider-b', 'b-match-1001', 'm-1001')
ON CONFLICT DO NOTHING;
