import type { VercelRequest, VercelResponse } from '@vercel/node';
import { preparaEliminazione, canaleBloccatoDaEliminazione } from '../../lib/canaliConfigurati.js';
import sql from '../../lib/db.js';
import { withErrorHandler, allowMethods, requireUserId, isInternalRequest } from '../_utils.js';
import { stripAdminOnlyFields, keepAdminFieldsSql } from '../../lib/adminFields.js';
import { primoCanaleNonAmministrato } from '../../lib/proprietaCanali.js';

// Campi condivisi dal profilo primario — mai salvati nei profili secondari
const SHARED_AMAZON_FIELDS = ['credentialId', 'credentialSecret', 'marketplace', 'version'] as const;
const SHARED_ALI_FIELDS    = ['appKey', 'appSecret'] as const;

function extractSharedCreds(data: Record<string, any>) {
  const am = (data.amazon ?? {}) as Record<string, any>;
  const al = (data.aliexpress ?? {}) as Record<string, any>;
  return {
    amazon:    Object.fromEntries(SHARED_AMAZON_FIELDS.map(k => [k, am[k] ?? ''])),
    aliexpress: Object.fromEntries(SHARED_ALI_FIELDS.map(k => [k, al[k] ?? ''])),
  };
}

function stripSharedCreds(data: Record<string, any>): Record<string, any> {
  const copy = { ...data };
  if (copy.amazon) {
    const am = { ...copy.amazon };
    for (const k of SHARED_AMAZON_FIELDS) delete am[k];
    copy.amazon = am;
  }
  if (copy.aliexpress) {
    const al = { ...copy.aliexpress };
    for (const k of SHARED_ALI_FIELDS) delete al[k];
    copy.aliexpress = al;
  }
  return copy;
}

/** Soglia solo informativa (log). Nessuna azione automatica sui dati. */
const SOGLIA_AVVISO = 10_000;
/** Limite di una singola scrittura: oltre, il salvataggio è rifiutato (413) e i dati esistenti restano intatti. */
const LIMITE_SCRITTURA = 200_000;
/** Impostazioni lette dal database: oggetto, stringa JSON (righe legacy) o valore non valido. */
export function leggiImpostazioni(raw: unknown): { ok: true; data: Record<string, any> } | { ok: false } {
  if (raw == null) return { ok: true, data: {} };
  if (typeof raw === 'string') {
    try { const v = JSON.parse(raw); return v && typeof v === 'object' && !Array.isArray(v) ? { ok: true, data: v } : { ok: false }; }
    catch { return { ok: false }; }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? { ok: true, data: raw as Record<string, any> } : { ok: false };
}

export default withErrorHandler(async (req: VercelRequest, res: VercelResponse) => {
  if (!allowMethods(['GET', 'POST'], req, res)) return;
  const userId = requireUserId(req, res);
  if (!userId) return;

  const isSecondary = userId.includes(':');
  const primaryId   = isSecondary ? userId.split(':')[0] : null;

  if (req.method === 'GET') {
    // Una lettura non modifica MAI le impostazioni (prima: oltre 10.000 caratteri venivano azzerate).
    const rows = await sql`SELECT data, updated_at FROM settings WHERE user_id = ${userId}`;
    const raw  = rows[0]?.data ?? {};
    const letto = leggiImpostazioni(raw);
    if (!letto.ok) {
      // JSON non valido: errore esplicito, nessuna scrittura. Rispondere con valori vuoti farebbe
      // salvare alla Mini App una configurazione predefinita sopra quella esistente.
      console.error('[settings] GET userId:', userId, '— impostazioni non leggibili (JSON non valido), nessuna modifica');
      res.status(503).json({ error: 'Impostazioni temporaneamente non leggibili: riprova più tardi. Nessun dato è stato modificato.' });
      return;
    }
    const data = letto.data;
    const size = JSON.stringify(data).length;
    console.log('[settings] GET userId:', userId, 'rows:', rows.length, 'size:', size);
    if (size > SOGLIA_AVVISO) console.warn(`[settings] impostazioni grandi (${size} caratteri) per ${userId}: nessuna modifica`);

    // Per i profili secondari, inietta le credenziali del profilo primario
    let merged: Record<string, any> = data;
    if (isSecondary && primaryId) {
      const channelId = userId.split(':')[1]; // il canale di questo profilo
      const [primRow] = await sql`SELECT data FROM settings WHERE user_id = ${primaryId}`.catch(() => [null]);
      if (primRow) {
        const primData = (typeof primRow.data === 'string' ? JSON.parse(primRow.data) : primRow.data) as Record<string, any>;
        const shared = extractSharedCreds(primData);
        merged = {
          ...data,
          // Il profilo secondario pubblica sempre sul proprio canale
          channels: Array.isArray(data.channels) && data.channels.length > 0
            ? data.channels
            : [channelId],
          amazon: {
            enabled: primData.amazon?.enabled ?? false,
            ...data.amazon,
            ...shared.amazon,
          },
          aliexpress: {
            enabled: primData.aliexpress?.enabled ?? false,
            ...data.aliexpress,
            ...shared.aliexpress,
          },
        };
      }
    }

    const [countRow] = await sql`
      SELECT COUNT(*)::int AS cnt FROM published_posts WHERE user_id = ${userId}
    `.catch(() => [{ cnt: 0 }]);

    // _primaryChannels: sempre i canali del profilo primario, usati dal ChannelSwitcher
    // per sapere tra quali canali può ciclare (anche quando si è su un profilo secondario).
    let primaryChannels: string[];
    if (isSecondary && primaryId) {
      const [pRow] = await sql`SELECT data FROM settings WHERE user_id = ${primaryId}`.catch(() => [null]);
      const pData = pRow ? (typeof pRow.data === 'string' ? JSON.parse(pRow.data) : pRow.data) as Record<string, any> : {};
      primaryChannels = Array.isArray(pData.channels) ? pData.channels.filter(Boolean) : [];
    } else {
      primaryChannels = Array.isArray(merged.channels) ? (merged as any).channels.filter(Boolean) : [];
    }

    res.json({
      ...merged,
      _publishedCount: countRow?.cnt ?? 0,
      _primaryChannels: primaryChannels,
      // versione della riga letta: un client che la rimanda nel salvataggio viene fermato se nel frattempo è cambiata
      _aggiornatoIl: rows[0]?.updated_at ? new Date(rows[0].updated_at).toISOString() : null,
    });
    return;
  }

  // POST — salva settings
  const body = req.body as Record<string, any>;
  if (!body || typeof body !== 'object' || Array.isArray(body)) { res.status(400).json({ error: 'Impostazioni non valide' }); return; }
  const dimensione = JSON.stringify(body).length;
  if (dimensione > LIMITE_SCRITTURA) {
    // rifiutato senza toccare nulla: la configurazione salvata resta quella di prima
    console.warn(`[settings] SAVE userId: ${userId} — rifiutato: ${dimensione} caratteri (limite ${LIMITE_SCRITTURA})`);
    res.status(413).json({ error: `Impostazioni troppo grandi (${dimensione} caratteri, limite ${LIMITE_SCRITTURA}). Nessun dato è stato modificato.` });
    return;
  }
  // Controllo di versione facoltativo: se il client rimanda _aggiornatoIl e la riga è cambiata dopo, il salvataggio è rifiutato (409)
  const versione = typeof body._aggiornatoIl === 'string' ? body._aggiornatoIl : null;
  // I campi calcolati dal server (prefisso "_") non vengono mai salvati
  const data = Object.fromEntries(Object.entries(body).filter(([k]) => !k.startsWith('_'))) as Record<string, any>;
  const channels = Array.isArray(data?.channels) ? data.channels.filter((c: string) => typeof c === 'string' && c.trim()) : [];
  // Per i profili secondari, rimuovi le credenziali condivise (vengono sempre dal primario)
  const withChannels = isSecondary ? stripSharedCreds({ ...data, channels }) : { ...data, channels };
  // Campi amministrativi (es. blocked): l'utente non può impostarli né cancellarli.
  // Quelli già salvati nella riga vengono rimessi dal database nella stessa istruzione.
  const toSave = stripAdminOnlyFields(withChannels);
  if (data && typeof data === 'object' && 'blocked' in data) {
    console.warn('[settings] SAVE userId:', userId, '— campo "blocked" ignorato (solo admin)');
  }
  if (!isInternalRequest(req)) {
    // canali già configurati per questo utente: nessuna nuova verifica; quelli nuovi devono essere amministrati dall'utente
    const root = userId.split(':')[0];
    const righe = await sql`SELECT user_id, data FROM settings WHERE user_id = ${root} OR split_part(user_id, ':', 1) = ${root}`;
    const gia = new Set<string>();
    for (const r of righe) { const l = leggiImpostazioni(r.data); const d: any = l.ok ? l.data : {}; for (const c of d.channels ?? []) gia.add(String(c)); if (String(r.user_id).includes(':')) gia.add(String(r.user_id).split(':').slice(1).join(':')); }
    const daProfilo = isSecondary ? [userId.split(':').slice(1).join(':')] : [];
    const nuovi = [...new Set([...channels.map(String), ...daProfilo])].filter(c => !gia.has(c));
    const no = await primoCanaleNonAmministrato(userId, nuovi);
    if (no) {
      if (no.esito === 'sconosciuto') { res.status(503).json({ error: `Verifica del canale ${no.canale} non riuscita, riprova fra poco` }); return; }
      res.status(403).json({ error: `Non risulti amministratore del canale ${no.canale}: aggiungi il canale solo se ne sei amministratore e il bot è nel canale` }); return;
    }
  }
  console.log('[settings] SAVE userId:', userId, 'channels:', channels, 'secondary:', isSecondary);
  // Canali tolti dall'elenco: nessun nuovo invio verso di loro e attesa di quelli già partiti (i dati restano: OFF/rimozione
  // dall'elenco non cancella nulla; la cancellazione definitiva è il cestino del pannello). Lock condiviso: un salvataggio non si
  // intreccia con un'eliminazione in corso (e la riaggiunta di un canale appena eliminato avviene dopo, su dati puliti).
  // Un canale eliminato dal pannello non può essere ricreato da un salvataggio (anche obsoleto, es. Mini App aperta da prima)
  const msgEliminato = (c: string) => `Il canale ${c} è stato eliminato dal pannello di amministrazione. Ricarica la configurazione; per usarlo di nuovo va prima riammesso dall'amministratore.`;
  const eliminato = await canaleBloccatoDaEliminazione(sql, userId, channels);
  if (eliminato) { res.status(409).json({ error: msgEliminato(eliminato) }); return; }
  const [prima] = await sql`SELECT data FROM settings WHERE user_id = ${userId}`.catch(() => [] as any[]);
  const lettoPrima = leggiImpostazioni(prima?.data);
  const vecchi: string[] = lettoPrima.ok && Array.isArray(lettoPrima.data.channels) ? lettoPrima.data.channels.map(String) : [];
  const tolti = vecchi.filter(c => !channels.includes(c));
  const preparazioni = [] as { libera(): void }[];
  for (const c of tolti) preparazioni.push(await preparaEliminazione(userId.split(':')[0], c, 15_000));
  if ((preparazioni as any[]).some(p => p.scaduta)) {
    for (const p of preparazioni) p.libera();
    res.status(409).json({ error: 'Una pubblicazione verso un canale che stai togliendo è ancora in corso: nessuna modifica salvata, riprova fra poco.' });
    return;
  }
  let scritte: any[] = [];
  let bloccatoInTx: string | null = null;
  try {
    await sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock_shared(hashtext(${'postdealbot:canali:' + userId.split(':')[0]}))`;
      // ricontrollo sotto lock: un'eliminazione arrivata fra il primo controllo e la scrittura blocca il salvataggio
      bloccatoInTx = await canaleBloccatoDaEliminazione(tx, userId, channels);
      if (bloccatoInTx) return;
      scritte = await tx`
        INSERT INTO settings (user_id, data, updated_at) VALUES (${userId}, ${tx.json(toSave)}, now())
        ON CONFLICT (user_id) DO UPDATE
          SET data = EXCLUDED.data || ${keepAdminFieldsSql()}, updated_at = now()
          ${versione ? tx`WHERE settings.updated_at IS NULL OR date_trunc('milliseconds', settings.updated_at) <= ${versione}::timestamptz` : tx``}
        RETURNING updated_at
      `;
    });
  } finally { for (const p of preparazioni) p.libera(); }
  if (bloccatoInTx) { res.status(409).json({ error: msgEliminato(bloccatoInTx) }); return; }
  if (!scritte.length) {
    console.warn('[settings] SAVE userId:', userId, '— rifiutato: impostazioni modificate nel frattempo (versione', versione, ')');
    res.status(409).json({ error: 'Le impostazioni sono state modificate da un altro dispositivo o dall\'amministratore. Ricarica la pagina. Nessun dato è stato modificato.' });
    return;
  }
  res.json({ ok: true, _aggiornatoIl: new Date(scritte[0].updated_at).toISOString() });
});
