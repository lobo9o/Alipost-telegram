// Controlli prezzi a frequenza adattiva, pianificati per PROSSIMA SCADENZA di ogni post (published_posts.next_check_at).
// Spento per impostazione predefinita (PREZZI_FREQUENZA_ADATTIVA=on per attivarlo) e solo se la colonna esiste (migrazione
// separata, mai eseguita dal codice). Gli intervalli sono una PROPOSTA configurabile, non una scelta definitiva.
//
// Garanzie:
//  · un solo ciclo per utente radice (tutti i canali dell'utente insieme → GetItems raggruppati anche fra canali);
//  · selezione e "presa in carico" nella stessa istruzione (FOR UPDATE SKIP LOCKED + lease di 35 min, più lungo dell'attesa
//    massima nel gestore): cicli sovrapposti non
//    controllano due volte lo stesso post;
//  · budget per ciclo: nessuna raffica dopo un riavvio, i lavori scaduti si smaltiscono a rate dal più vecchio (nessuna fame);
//  · gli errori di prezzo recenti passano sempre per primi (non aspettano migliaia di vecchi post);
//  · AliExpress e multiprodotto non ERRORE (oggi saltati senza chiamata) non occupano più posti nel ciclo.

export interface Livello { finoMin: number; ogniMin: number }
export interface ConfigFrequenza { errore: Livello[]; normale: Livello[]; leaseMin: number; budgetPerCiclo: number; variazione: number }

const INF = Number.POSITIVE_INFINITY;
/** Configurazione APPROVATA il 30/11: errori come la proposta, offerte normali "intensiva" (simulazione 7 giorni). */
export const INTENSIVA_NORMALI: Livello[] = [
  { finoMin: 1440, ogniMin: 15 }, { finoMin: 3 * 1440, ogniMin: 30 }, { finoMin: 7 * 1440, ogniMin: 60 }, { finoMin: Infinity, ogniMin: 120 },
];
/** Proposta dell'utente (30/11). */
export const PROPOSTA: ConfigFrequenza = {
  errore: [
    { finoMin: 15, ogniMin: 1 }, { finoMin: 60, ogniMin: 2 }, { finoMin: 180, ogniMin: 5 }, { finoMin: 360, ogniMin: 15 },
    { finoMin: 1440, ogniMin: 30 }, { finoMin: 3 * 1440, ogniMin: 120 }, { finoMin: 7 * 1440, ogniMin: 360 }, { finoMin: INF, ogniMin: 1440 },
  ],
  normale: [
    { finoMin: 120, ogniMin: 15 }, { finoMin: 720, ogniMin: 30 }, { finoMin: 1440, ogniMin: 60 },
    { finoMin: 3 * 1440, ogniMin: 180 }, { finoMin: 7 * 1440, ogniMin: 360 }, { finoMin: INF, ogniMin: 1440 },
  ],
  leaseMin: 35, budgetPerCiclo: 60, variazione: 0.1,   // lease > attesa massima nel gestore (30 min per i vecchi post)
};

export function intervalloMin(cfg: ConfigFrequenza, errore: boolean, etaMin: number): number {
  for (const l of errore ? cfg.errore : cfg.normale) if (etaMin < l.finoMin) return l.ogniMin;
  return (errore ? cfg.errore : cfg.normale).at(-1)!.ogniMin;
}

/** Prossimo controllo dopo quello appena fatto: intervallo del livello di età + piccola variazione (evita onde sincronizzate). */
export function prossimoControllo(cfg: ConfigFrequenza, errore: boolean, pubblicatoMs: number, oraMs: number, casuale = Math.random): number {
  const ivMs = intervalloMin(cfg, errore, (oraMs - pubblicatoMs) / 60_000) * 60_000;
  return oraMs + ivMs * (1 + (casuale() * 2 - 1) * cfg.variazione);
}

/** Post per cui un controllo serve davvero (gli altri non ricevono mai next_check_at). */
export const controllabile = (p: { platform?: string; isMulti?: boolean; customText?: unknown }) =>
  p.platform !== 'aliexpress' && (!p.isMulti || String(p.customText ?? '').toUpperCase().includes('ERRORE'));

export const frequenzaAdattivaAttiva = () => ['on', '1', 'true'].includes(String(process.env.PREZZI_FREQUENZA_ADATTIVA ?? '').toLowerCase());

let colonnaPresente: boolean | null = null;
export async function colonnaDisponibile(sql: any): Promise<boolean> {
  if (colonnaPresente !== null) return colonnaPresente;
  // si memorizza solo una risposta vera del database: se la verifica fallisce, per questo giro "assente" e si riprova al giro dopo
  let r: any[];
  try { r = await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'published_posts' AND column_name = 'next_check_at'`; }
  catch { return false; }
  colonnaPresente = r.length > 0;
  if (!colonnaPresente) console.warn('[prezzi] frequenza adattiva richiesta ma colonna next_check_at assente: uso il ciclo attuale');
  return colonnaPresente;
}
export function _azzeraColonna() { colonnaPresente = null; }

/**
 * Seleziona e prende in carico i post DOVUTI di tutti i canali dell'utente radice: errori di prezzo nelle prime 24 h per primi,
 * poi in ordine di scadenza. Lease: next_check_at = ora + leaseMin (se il processo cade, il post torna dovuto da solo).
 * `filtro` = frammento SQL dei canali configurati (lib/canaliConfigurati) o TRUE.
 */
export async function prendiDovuti(sql: any, root: string, cfg: ConfigFrequenza, filtro: any, colonne: any) {
  return sql`
    WITH dovuti AS (
      SELECT id AS dovuto_id FROM published_posts
      WHERE (user_id = ${root} OR user_id LIKE ${root + ':%'})
        AND ${filtro}
        AND NOT COALESCE(terminata, false)
        AND next_check_at IS NOT NULL AND next_check_at <= now()
      ORDER BY (custom_text ILIKE '%ERRORE%' AND published_at > now() - interval '24 hours') DESC, next_check_at ASC
      LIMIT ${cfg.budgetPerCiclo}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE published_posts SET next_check_at = now() + ${cfg.leaseMin + ' minutes'}::interval, last_checked_at = now()
    FROM dovuti WHERE published_posts.id = dovuti.dovuto_id   -- nome diverso: RETURNING con colonne non qualificate non è ambiguo
    RETURNING ${colonne}`;
}

/** Dopo il controllo: prossima scadenza. API non verificabile (429/5xx) → riprova presto ma non subito (5 min o meno). */
export async function fissaProssimo(sql: any, id: string, cfg: ConfigFrequenza, errore: boolean, pubblicato: Date | string, nonVerificato = false, ora = Date.now()) {
  let quando = prossimoControllo(cfg, errore, new Date(pubblicato).getTime(), ora);
  if (nonVerificato) quando = Math.min(quando, ora + 5 * 60_000);
  await sql`UPDATE published_posts SET next_check_at = ${new Date(quando)} WHERE id = ${id} AND NOT COALESCE(terminata, false)`;
}

/** Configurazione predefinita della frequenza adattiva: errori come la proposta, offerte normali intensiva. */
export const APPROVATA: ConfigFrequenza = { ...PROPOSTA, normale: INTENSIVA_NORMALI };
