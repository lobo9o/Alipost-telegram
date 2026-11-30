-- Frequenza adattiva dei controlli prezzi: prossima scadenza per post. Da eseguire SOLO su autorizzazione, dopo un backup.
-- Il codice non la esegue mai da solo: senza la colonna la frequenza adattiva resta inattiva (ciclo attuale).
-- Durata prevista: istantanea (colonna nullable senza default = solo catalogo); l'indice è parziale e piccolo.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE published_posts ADD COLUMN IF NOT EXISTS next_check_at timestamptz;
COMMIT;
-- fuori dalla transazione per non bloccare le scritture durante la creazione
CREATE INDEX CONCURRENTLY IF NOT EXISTS published_posts_next_check_idx
  ON published_posts (next_check_at) WHERE NOT COALESCE(terminata, false) AND next_check_at IS NOT NULL;
-- Nessun riempimento qui: il ciclo assegna la prima scadenza a rate (max 500 per utente per ciclo).
