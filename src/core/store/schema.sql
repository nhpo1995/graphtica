CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS modules (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
  build_tool TEXT, service_name TEXT, port INTEGER, context_path TEXT,
  parent_id INTEGER REFERENCES modules(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS module_deps (
  module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE,
  depends_on_id INTEGER REFERENCES modules(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY, module_id INTEGER REFERENCES modules(id) ON DELETE SET NULL,
  path TEXT UNIQUE NOT NULL, lang TEXT, hash TEXT, mtime INTEGER, size INTEGER, loc INTEGER,
  rank REAL DEFAULT 0, parse_ok INTEGER DEFAULT 1, generated INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_files_module ON files(module_id);

CREATE TABLE IF NOT EXISTS file_context (
  file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  package TEXT, imports_json TEXT
);

CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, name TEXT NOT NULL, fqn TEXT NOT NULL,
  signature TEXT, modifiers TEXT, line_start INTEGER, line_end INTEGER,
  doc TEXT, rank REAL DEFAULT 0, type_ref TEXT, param_types TEXT
);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_fqn ON symbols(fqn);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_symbols_parent ON symbols(parent_id);

CREATE TABLE IF NOT EXISTS refs (
  id INTEGER PRIMARY KEY,
  src_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, target_name TEXT NOT NULL,
  target_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  line INTEGER, confidence REAL DEFAULT 1.0,
  site_id INTEGER, receiver_type TEXT, args_json TEXT, call_json TEXT,
  resolved INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_refs_src ON refs(src_id);
CREATE INDEX IF NOT EXISTS idx_refs_target ON refs(target_id);
CREATE INDEX IF NOT EXISTS idx_refs_tname ON refs(target_name);
CREATE INDEX IF NOT EXISTS idx_refs_site ON refs(site_id);

CREATE TABLE IF NOT EXISTS annotations (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, name TEXT, args_json TEXT);
CREATE INDEX IF NOT EXISTS idx_annotations_symbol ON annotations(symbol_id);
CREATE TABLE IF NOT EXISTS tags (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, key TEXT, value TEXT);

CREATE TABLE IF NOT EXISTS endpoints (
  id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  http_method TEXT, path TEXT, path_norm TEXT,
  module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS remote_calls (
  id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  client TEXT, target_service TEXT, http_method TEXT, path TEXT, path_norm TEXT,
  endpoint_id INTEGER REFERENCES endpoints(id) ON DELETE SET NULL,
  line INTEGER, confidence REAL DEFAULT 1.0,
  module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE, variants_json TEXT
);
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  broker TEXT, direction TEXT, name TEXT, line INTEGER,
  module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS entities (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, table_name TEXT);

CREATE TABLE IF NOT EXISTS constants (
  symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  value TEXT, value_expr TEXT
);

CREATE TABLE IF NOT EXISTS comments (
  file_id INTEGER REFERENCES files(id) ON DELETE CASCADE,
  line_start INTEGER, line_end INTEGER, kind TEXT, col_start INTEGER, col_end INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comments_file ON comments(file_id);

CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(name, fqn, doc, content='symbols', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS symbols_ai AFTER INSERT ON symbols BEGIN
  INSERT INTO symbols_fts(rowid, name, fqn, doc) VALUES (new.id, new.name, new.fqn, new.doc);
END;
CREATE TRIGGER IF NOT EXISTS symbols_ad AFTER DELETE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, fqn, doc) VALUES ('delete', old.id, old.name, old.fqn, old.doc);
END;
