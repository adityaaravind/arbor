-- Synthetic Chromium "History" database: the urls table with Chromium's column names.
-- last_visit_time is microseconds since 1601-01-01 UTC (13348540800000000 = 2024-01-01T00:00:00Z).
CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
INSERT INTO meta VALUES ('version', '67');
CREATE TABLE urls(
  id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR,
  visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL,
  last_visit_time INTEGER NOT NULL, hidden INTEGER DEFAULT 0 NOT NULL
);
INSERT INTO urls (url, title, visit_count, last_visit_time, hidden) VALUES
  ('https://en.wikipedia.org/wiki/Graph_theory', 'Graph theory - Wikipedia', 7, 13361673600000000, 0),
  ('https://docs.example.com/', 'Example Docs', 3, 13348540800000000, 0),
  ('https://news.example.org/item?id=42', 'A story', 1, 13355000000000000, 0),
  ('https://hidden.example.com/frame', 'Hidden subframe', 1, 13355000000000000, 1),
  ('chrome://newtab/', 'New Tab', 20, 13361673600000000, 0),
  ('https://never.example.com/', 'Never visited', 0, 0, 0);
-- Present in real History files; the importer must never read them for anything.
CREATE TABLE keyword_search_terms(keyword_id INTEGER NOT NULL, url_id INTEGER NOT NULL, term LONGVARCHAR NOT NULL, normalized_term LONGVARCHAR NOT NULL);
