-- Synthetic Firefox places.sqlite: moz_places and moz_bookmarks with Firefox's column names and root GUIDs.
-- Times are microseconds since the Unix epoch (1717200000000000 = 2024-06-01T00:00:00Z).
CREATE TABLE moz_places (
  id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, rev_host LONGVARCHAR,
  visit_count INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL, typed INTEGER DEFAULT 0 NOT NULL,
  frecency INTEGER DEFAULT -1 NOT NULL, last_visit_date INTEGER, guid TEXT
);
INSERT INTO moz_places (id, url, title, visit_count, hidden, last_visit_date) VALUES
  (1, 'https://www.mozilla.org/en-US/', 'Mozilla', 4, 0, 1717200000000000),
  (2, 'https://developer.mozilla.org/en-US/docs/Web', 'MDN Web Docs', 9, 0, 1704067200000000),
  (3, 'javascript:void(0)', 'A bookmarklet', 0, 0, NULL),
  (4, 'place:sort=8&maxResults=10', 'Recent tags', 0, 0, NULL),
  (5, 'https://bookmarked-only.example.com/', 'Bookmarked, never visited', 0, 0, NULL),
  (6, 'https://redirect.example.com/', 'Hidden redirect', 1, 1, 1710000000000000);
CREATE TABLE moz_bookmarks (
  id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER DEFAULT NULL, parent INTEGER, position INTEGER,
  title LONGVARCHAR, keyword_id INTEGER, folder_type TEXT, dateAdded INTEGER, lastModified INTEGER, guid TEXT
);
INSERT INTO moz_bookmarks (id, type, fk, parent, position, title, dateAdded, guid) VALUES
  (1, 2, NULL, 0, 0, '', 1704067200000000, 'root________'),
  (2, 2, NULL, 1, 0, 'menu', 1704067200000000, 'menu________'),
  (3, 2, NULL, 1, 1, 'toolbar', 1704067200000000, 'toolbar_____'),
  (4, 2, NULL, 1, 2, 'tags', 1704067200000000, 'tags________'),
  (5, 2, NULL, 1, 3, 'unfiled', 1704067200000000, 'unfiled_____'),
  (6, 2, NULL, 1, 4, 'mobile', 1704067200000000, 'mobile______'),
  (7, 2, NULL, 3, 0, 'Research', 1704067200000000, 'folder000001'),
  (8, 2, NULL, 4, 0, 'some-tag', 1704067200000000, 'tagfolder001'),
  (10, 1, 1, 3, 1, 'Mozilla', 1717200000000000, 'bookmark0001'),
  (11, 1, 2, 7, 0, 'MDN', 1704067200000000, 'bookmark0002'),
  (12, 1, 1, 8, 0, NULL, 1704067200000000, 'tagentry0001'),
  (13, 1, 3, 2, 0, 'Bookmarklet', 1704067200000000, 'bookmark0003'),
  (14, 1, 4, 5, 0, 'Recent tags', 1704067200000000, 'bookmark0004'),
  (15, 3, NULL, 2, 1, NULL, 1704067200000000, 'separator001'),
  (16, 1, 5, 5, 1, NULL, 1704067200000000, 'bookmark0005');
