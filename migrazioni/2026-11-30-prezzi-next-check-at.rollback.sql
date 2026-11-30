-- Annullamento: prima spegnere PREZZI_FREQUENZA_ADATTIVA (il codice torna al ciclo attuale), poi:
DROP INDEX CONCURRENTLY IF EXISTS published_posts_next_check_idx;
ALTER TABLE published_posts DROP COLUMN IF EXISTS next_check_at;
