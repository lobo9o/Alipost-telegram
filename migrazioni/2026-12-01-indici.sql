-- Indici per le interrogazioni dei timer (P3.5). NON eseguita. Solo con autorizzazione esplicita.
-- CONCURRENTLY: nessun blocco delle scritture; da eseguire FUORI da una transazione, una istruzione alla volta.
-- Rollback: migrazioni/2026-12-01-indici-rollback.sql. Nessun dato modificato.
-- published_posts: ciclo prezzi (per profilo, non terminati, ordinati per ultimo controllo), conservazione "ultimi 100", dedup Monitor 24 h
CREATE INDEX CONCURRENTLY IF NOT EXISTS published_posts_utente_aperti_idx ON published_posts (user_id, last_checked_at) WHERE NOT COALESCE(terminata, false);
CREATE INDEX CONCURRENTLY IF NOT EXISTS published_posts_utente_data_idx ON published_posts (user_id, published_at DESC);
-- autopost_queue: scelta della bozza (utente, stato, immediate, data) e dedup del Monitor sulle bozze
CREATE INDEX CONCURRENTLY IF NOT EXISTS autopost_queue_utente_stato_idx ON autopost_queue (user_id, status, created_at);
-- price_history: già indicizzata (product_id, platform[, recorded_at]) — nessun nuovo indice; la pulizia oltre 180 giorni usa recorded_at:
CREATE INDEX CONCURRENTLY IF NOT EXISTS price_history_data_idx ON price_history (recorded_at);
