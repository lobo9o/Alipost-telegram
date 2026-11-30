// Fonte unica dei canali configurati: la tabella settings, letta con la STESSA logica del pannello PostDeal Admin
// (api/admin/dashboard.ts → getData): per ogni utente radice, i canali in data.channels del profilo principale e dei
// profili secondari "radice:canale". Le righe *_dev sono l'istanza di sviluppo (nascoste dal pannello, gestite a parte).
// Nessun elenco statico di ID. Un canale OFF (attivo=false) resta configurato: si rispetta il suo stato, non si cancella nulla.
// La data dell'ultima pubblicazione non conta.
//
// Concorrenza: l'eliminazione di un canale prende un lock consultivo ESCLUSIVO per utente radice; chi crea dati per un
// canale (bozze, coda, cache, post pubblicati) prende lo stesso lock CONDIVISO, ricontrolla che il canale esista e scrive
// nella stessa transazione. Così un processo partito prima della cancellazione non può ricreare i dati appena eliminati.

type Db = any;   // postgres.Sql o TransactionSql

// Attivazione controllata senza nuovo deploy: CANALI_PROTEZIONE=on (predefinito spento = comportamento precedente).
// L'eliminazione dal cestino resta comunque definitiva.
// REVISIONE 2: spenta per impostazione predefinita, attivazione separata e osservabile (CANALI_PROTEZIONE=on), prima delle
// ottimizzazioni Amazon. Spenta = comportamento di produzione f81ca431 (nessun filtro né rifiuto).
export const protezioneAttiva = () => ['on', '1', 'true', 'si', 'sì'].includes(String(process.env.CANALI_PROTEZIONE ?? '').trim().toLowerCase());

export interface CanaleUfficiale { channelId: string; profileId: string; attivo: boolean }

const leggi = (d: unknown): Record<string, any> => {
  if (typeof d === 'string') { try { return JSON.parse(d); } catch { return {}; } }
  return (d && typeof d === 'object') ? d as Record<string, any> : {};
};
export const radiceDi = (userId: string) => String(userId).split(':')[0];
export const canaleDi = (userId: string) => (String(userId).includes(':') ? String(userId).split(':').slice(1).join(':') : null);

/** Come il pannello: radice → (canale → profilo e stato). Il profilo secondario prevale sul principale. */
export function canaliDaSettings(rows: { user_id: string; data: unknown }[], { includiDev = false } = {}) {
  const out = new Map<string, Map<string, CanaleUfficiale>>();
  for (const r of rows) {
    const uid = String(r.user_id);
    if (!includiDev && uid.endsWith('_dev')) continue;
    const root = radiceDi(uid); const cfg = leggi(r.data);
    if (!out.has(root)) out.set(root, new Map());
    const m = out.get(root)!;
    for (const ch of (Array.isArray(cfg.channels) ? cfg.channels.filter(Boolean) : [])) {
      const id = String(ch);
      if (!m.has(id) || uid.includes(':')) m.set(id, { channelId: id, profileId: uid, attivo: !!cfg.attivo });
    }
  }
  return out;
}

async function righeDi(db: Db, root: string) {
  return db`SELECT user_id, data FROM settings WHERE user_id = ${root} OR split_part(user_id, ':', 1) = ${root}`;
}

/**
 * Il canale di destinazione è ancora configurato per questo utente?
 * channel = null → il profilo principale (deve esistere la sua riga).
 * Vale anche per i canali OFF: lo stato attivo lo decide il chiamante, come oggi.
 */
export async function canaleConfigurato(db: Db, root: string, channel: string | null): Promise<boolean> {
  const rows = await righeDi(db, root);
  if (!rows.some((r: any) => String(r.user_id) === root)) return false;
  if (channel == null || channel === '') return true;
  if (rows.some((r: any) => String(r.user_id) === `${root}:${channel}`)) return true;
  return canaliDaSettings(rows, { includiDev: true }).get(root)?.has(String(channel)) ?? false;
}

/** Profilo (radice o radice:canale) + eventuale canale di destinazione esplicito. */
export async function profiloConfigurato(db: Db, userId: string, destChannel?: string | null): Promise<boolean> {
  if (!protezioneAttiva()) return true;
  return canaleConfigurato(db, radiceDi(userId), destChannel ?? canaleDi(userId));
}

const chiaveLock = (root: string) => `postdealbot:canali:${root}`;

// ── Tre stati: configurato · rimosso · non verificabile (errore del database). Mai "esiste" per difetto. ──
export type StatoCanale = 'configurato' | 'rimosso' | 'sconosciuto';
export async function statoProfilo(db: Db, userId: string, destChannel?: string | null): Promise<StatoCanale> {
  if (!protezioneAttiva()) return 'configurato';
  try { return (await canaleConfigurato(db, radiceDi(userId), destChannel ?? canaleDi(userId))) ? 'configurato' : 'rimosso'; }
  catch (e: any) { console.warn(`[canali] verifica non riuscita per ${userId}${destChannel ? ' → ' + destChannel : ''}: ${e?.message ?? e}`); return 'sconosciuto'; }
}

// ── Effetti esterni (invii Telegram) in corso, per processo ──
// Un invio si registra PRIMA di controllare il canale; l'eliminazione segna il canale come "in eliminazione" e attende la
// fine degli invii già registrati (nessuna transazione aperta durante le richieste di rete). Dopo il segno, nuovi invii
// verso quel canale sono rifiutati. Vale per il singolo processo del bot (il Monitor e il pannello girano nello stesso);
// il database resta protetto comunque dal lock consultivo.
const chiaveInvio = (root: string, ch: string | null) => `${root}|${ch ?? ''}`;
const inviiInCorso = new Map<string, number>();
const inEliminazione = new Map<string, number>();   // chiave → numero di eliminazioni in corso (radice intera: ch = '*')
const attese: (() => void)[] = [];
const segnala = () => { for (const f of attese.splice(0)) f(); };
const bloccato = (root: string, ch: string | null) => inEliminazione.has(chiaveInvio(root, ch)) || inEliminazione.has(chiaveInvio(root, '*'));

export interface Invio { fine(): void; /** false se il canale è stato eliminato (anche se poi riaggiunto) dopo l'inizio */ valida(): boolean; generazione: number }
/** Registra un effetto esterno verso il canale. null = non eseguire (rimosso o in eliminazione); 'sconosciuto' = riprovare più tardi. */
export async function iniziaInvio(db: Db, userId: string, destChannel: string | null | undefined): Promise<Invio | 'rimosso' | 'sconosciuto'> {
  const root = radiceDi(userId), ch = destChannel ?? canaleDi(userId);
  if (bloccato(root, ch)) return 'rimosso';
  const k = chiaveInvio(root, ch);
  inviiInCorso.set(k, (inviiInCorso.get(k) ?? 0) + 1);
  const gen = generazione(root, ch);
  let chiuso = false;
  const invio: Invio = { fine() { if (chiuso) return; chiuso = true; const n = (inviiInCorso.get(k) ?? 1) - 1; if (n <= 0) inviiInCorso.delete(k); else inviiInCorso.set(k, n); segnala(); }, valida: () => generazione(root, ch) === gen, generazione: gen };
  const st = await statoProfilo(db, userId, destChannel);
  if (st !== 'configurato' || bloccato(root, ch)) { invio.fine(); return st === 'sconosciuto' ? 'sconosciuto' : 'rimosso'; }
  return invio;
}
/** Blocca nuovi invii verso il canale (o verso tutti i canali dell'utente con channel = '*') e attende quelli in corso. */
export async function preparaEliminazione(root: string, channel: string, maxAttesaMs = 60_000): Promise<{ libera(): void; inviiAttesi: number; scaduta: boolean }> {
  const k = chiaveInvio(root, channel);
  inEliminazione.set(k, (inEliminazione.get(k) ?? 0) + 1);
  const coinvolti = () => [...inviiInCorso.entries()].filter(([x]) => channel === '*' ? x.startsWith(root + '|') : x === k).reduce((a, [, n]) => a + n, 0);
  const iniziali = coinvolti(); const fine = Date.now() + maxAttesaMs; let scaduta = false;
  while (coinvolti() > 0) {
    if (Date.now() >= fine) { scaduta = true; break; }
    await new Promise<void>(r => { const f = () => { clearTimeout(t); r(); }; const t = setTimeout(() => { const i = attese.indexOf(f); if (i >= 0) attese.splice(i, 1); r(); }, 250); attese.push(f); });
  }
  return { inviiAttesi: iniziali, scaduta, libera() { const n = (inEliminazione.get(k) ?? 1) - 1; if (n <= 0) inEliminazione.delete(k); else inEliminazione.set(k, n); } };
}
// ── Generazioni (per processo): ogni eliminazione di un canale ne aumenta il numero. Un lavoro partito prima (Monitor,
// pubblicazione) porta con sé la generazione iniziale e non può più scrivere se è cambiata, anche se il canale è stato
// riaggiunto nel frattempo. Mappa limitata (solo canali eliminati, max 1.000 voci).
const generazioni = new Map<string, number>();
export function generazione(root: string, ch: string | null): number {
  return (generazioni.get(chiaveInvio(root, ch)) ?? 0) + (generazioni.get(chiaveInvio(root, '*')) ?? 0);
}
export function nuovaGenerazione(root: string, ch: string | '*') {
  const k = chiaveInvio(root, ch);
  if (!generazioni.has(k) && generazioni.size >= 1000) generazioni.delete(generazioni.keys().next().value as string);
  generazioni.set(k, (generazioni.get(k) ?? 0) + 1);
}
/** "radice|canale|generazione" per le richieste interne (es. Monitor → /api/autopost). */
export const firmaGenerazione = (userId: string, ch: string | null | undefined, inizio = Date.now()) => { const r = radiceDi(userId), c = ch ?? canaleDi(userId); return `${r}|${c ?? ''}|${generazione(r, c)}|${inizio}`; };
export function generazioneValida(firma: string | undefined | null): boolean {
  if (!firma) return true;                       // richieste senza firma (Mini App): nessun vincolo
  const [r, c, g] = String(firma).split('|'); return generazione(r, c || null) === Number(g);
}
/**
 * Come generazioneValida, ma anche dopo un riavvio (le generazioni in memoria ripartono da zero, la mappa ha 1.000 voci):
 * confronta l'istante di inizio del lavoro con lo storico persistente delle eliminazioni del canale nel profilo principale.
 */
export async function lavoroAncoraValido(db: Db, firma: string | undefined | null): Promise<boolean> {
  if (!firma) return true;
  if (!generazioneValida(firma)) return false;
  const [r, c, , t] = String(firma).split('|'); const inizio = Number(t);
  if (!c || !Number.isFinite(inizio)) return true;
  const [row] = await db`SELECT data FROM settings WHERE user_id = ${r}`;
  const d = leggi(row?.data); const ultima = Date.parse(String((d.canaliEliminatiStorico ?? {})[c] ?? (d.canaliEliminati ?? {})[c] ?? ''));
  return !(Number.isFinite(ultima) && ultima >= inizio);
}

export function _statoInvii() { return { inCorso: inviiInCorso.size, inEliminazione: inEliminazione.size, attese: attese.length }; }

/**
 * Esegue fn in una transazione con lock condiviso, solo se il canale è ancora configurato.
 * Restituisce null (senza eseguire fn) se il canale è stato eliminato.
 */
export async function conCanaleConfigurato<T>(db: Db, userId: string, destChannel: string | null | undefined, fn: (tx: Db) => Promise<T>): Promise<T | null> {
  const root = radiceDi(userId);
  return db.begin(async (tx: Db) => {
    await tx`SELECT pg_advisory_xact_lock_shared(hashtext(${chiaveLock(root)}))`;
    if (!(await profiloConfigurato(tx, userId, destChannel))) return null;
    return fn(tx);
  });
}

/**
 * Filtro SQL per i controlli prezzo del ciclo di "baseUserId" (alias della tabella: published_posts).
 * Tiene: i post del profilo principale; i post di profili secondari configurati; i post registrati con un vecchio
 * identificativo del profilo ma pubblicati in un canale oggi configurato (chat_id = canale di un profilo secondario).
 * Esclude: i post di canali rimossi. I dati restano nel database (la pulizia è un passo separato).
 */
export function filtroPostConfigurati(sql: Db, baseUserId: string) {
  if (!protezioneAttiva()) return sql`TRUE`;
  return sql`(
    published_posts.user_id = ${baseUserId}
    OR EXISTS (SELECT 1 FROM settings s WHERE s.user_id = published_posts.user_id)
    OR EXISTS (SELECT 1 FROM settings s WHERE s.user_id = ${baseUserId} || ':' || published_posts.chat_id::text)
  )`;
}

/** Come filtroPostConfigurati ma per query su tutti gli utenti (price-watch): profilo esistente o canale reale configurato. */
export function filtroPostConfiguratiTutti(sql: Db, alias = 'published_posts') {
  if (!protezioneAttiva()) return sql`TRUE`;
  const t = sql(alias);
  return sql`(
    EXISTS (SELECT 1 FROM settings s WHERE s.user_id = ${t}.user_id)
    OR EXISTS (SELECT 1 FROM settings s WHERE s.user_id = split_part(${t}.user_id, ':', 1) || ':' || ${t}.chat_id::text)
  )`;
}

/** Canali eliminati dal cestino: data.canaliEliminati { canale: ISO } nel profilo principale (campo amministrativo). */
export function canaliEliminatiDi(dataPrincipale: unknown): Record<string, string> {
  const d = leggi(dataPrincipale).canaliEliminati; return d && typeof d === 'object' ? d as Record<string, string> : {};
}
/** Un salvataggio o un'aggiunta automatica non può ricreare un canale eliminato finché l'admin non lo riammette. */
export async function canaleBloccatoDaEliminazione(db: Db, userId: string, channels: string[] = []): Promise<string | null> {
  const root = radiceDi(userId);
  const [r] = await db`SELECT data FROM settings WHERE user_id = ${root}`;
  const elim = canaliEliminatiDi(r?.data);
  const ch = canaleDi(userId);
  for (const c of [...(ch ? [ch] : []), ...channels.map(String)]) if (elim[c]) return c;
  return null;
}

export interface EsitoEliminazione { trovato: boolean; condiviso?: boolean; profiloEliminato?: boolean; righe: Record<string, number> }

/**
 * Eliminazione DEFINITIVA di un canale (pulsante cestino del pannello). Una sola transazione:
 * 1) lock esclusivo per utente (blocca chi sta creando dati per i suoi canali e lo fa ripartire dopo, senza ricrearli);
 * 2) toglie il canale dall'elenco; elimina il profilo secondario del canale;
 * 3) se il canale resta configurato in un altro profilo dello stesso utente → si ferma (dati condivisi, nulla cancellato);
 * 4) elimina i dati ESCLUSIVI del canale: coda e bozze, post salvati, cache offerte, emoji, tag, template, layout e tastiere
 *    del profilo del canale (non quelli usati da altri profili), post personalizzati, associazioni Monitor verso il canale,
 *    quiz del canale e registrazioni dei post pubblicati (→ niente più controlli prezzo).
 * Conserva: price_history (minimi storici, per prodotto), sessioni Telegram, PostTap, credenziali e dati del profilo principale,
 * messaggi pubblicati su Telegram (non vengono toccati).
 */
export async function eliminaCanale(db: Db, profileId: string, channelId: string): Promise<EsitoEliminazione> {
  const root = radiceDi(profileId); const K = `${root}:${channelId}`;
  const esito: EsitoEliminazione = await db.begin(async (tx: Db) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${chiaveLock(root)}))`;
    const righe: Record<string, number> = {};
    // Riga bloccata (FOR UPDATE) e scrittura comunque condizionata al valore letto: nessuna modifica contemporanea persa
    // (stessa regola delle altre operazioni admin). Se cambia nel frattempo si rilegge (max 5 volte).
    let profiloEliminato = false, scritto = false, eraNellElenco = false;
    for (let tentativo = 0; tentativo < 5 && !scritto; tentativo++) {
      const [row] = await tx`SELECT data FROM settings WHERE user_id = ${profileId} FOR UPDATE`;
      if (!row) return { trovato: false, righe };
      const originale = row.data;                                   // valore letto: usato solo per il confronto
      const cfg = JSON.parse(JSON.stringify(leggi(row.data)));      // copia: non modificare il valore di confronto
      eraNellElenco = (Array.isArray(cfg.channels) ? cfg.channels : []).some((c: string) => String(c) === channelId);
      cfg.channels = (Array.isArray(cfg.channels) ? cfg.channels : []).filter((c: string) => String(c) !== channelId);
      if (profileId.includes(':') && cfg.channels.length === 0) {
        scritto = (await tx`DELETE FROM settings WHERE user_id = ${profileId} AND data = ${tx.json(originale)} RETURNING 1`).length > 0; profiloEliminato = scritto;
      } else {
        scritto = (await tx`UPDATE settings SET data = ${tx.json(cfg)}, updated_at = NOW() WHERE user_id = ${profileId} AND data = ${tx.json(originale)} RETURNING user_id`).length > 0;
      }
    }
    if (!scritto) throw new Error('impostazioni modificate di continuo durante l\'eliminazione: riprova');
    if (K !== profileId) righe.settings = (await tx`DELETE FROM settings WHERE user_id = ${K} RETURNING 1`).length;
    const eraConfigurato = eraNellElenco || (righe.settings ?? 0) > 0 || profileId === K;

    // ancora configurato altrove (stesso canale in un altro profilo dello stesso utente)? → dati condivisi, ci si ferma qui
    if (await canaleConfigurato(tx, root, channelId)) return { trovato: true, condiviso: true, profiloEliminato, righe };
    // (solo se il canale era davvero configurato e non lo è più altrove) segno persistente dell'eliminazione nel profilo principale (campo amministrativo: un salvataggio dell'utente non lo toglie)
    // riga in formato oggetto o stringa JSON (legacy): normalizzata, mai sostituita da un oggetto vuoto
    if (eraConfigurato) await tx`UPDATE settings SET data = jsonb_set(jsonb_set(
        CASE WHEN jsonb_typeof(data) = 'object' THEN data WHEN jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) = '{' THEN (data #>> '{}')::jsonb ELSE '{}'::jsonb END,
        '{canaliEliminati}',
        COALESCE((CASE WHEN jsonb_typeof(data) = 'object' THEN data WHEN jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) = '{' THEN (data #>> '{}')::jsonb ELSE '{}'::jsonb END) -> 'canaliEliminati', '{}'::jsonb) || jsonb_build_object(${channelId}::text, now()::text), true),
        '{canaliEliminatiStorico}',
        COALESCE((CASE WHEN jsonb_typeof(data) = 'object' THEN data WHEN jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) = '{' THEN (data #>> '{}')::jsonb ELSE '{}'::jsonb END) -> 'canaliEliminatiStorico', '{}'::jsonb) || jsonb_build_object(${channelId}::text, now()::text), true),
        updated_at = NOW()
      WHERE user_id = ${root}`;

    const del = async (nome: string, q: Promise<any[]>) => { righe[nome] = (righe[nome] ?? 0) + (await q).length; };
    // configurazioni del profilo del canale non usate da altri profili (id citato in altre righe = condiviso)
    const nonCondivisi = (tab: string) => tx.unsafe(`
      DELETE FROM ${tab} t WHERE t.user_id = $1
        AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.data::text LIKE '%' || t.id || '%')
        AND NOT EXISTS (SELECT 1 FROM layouts l WHERE l.user_id <> $1 AND l.keyboard_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.user_id <> $1 AND (p.template_id = t.id OR p.layout_id = t.id OR p.keyboard_id = t.id))
        AND NOT EXISTS (SELECT 1 FROM published_posts pp WHERE pp.user_id <> $1 AND pp.layout_id = t.id)
      RETURNING 1`, [K]);
    await del('autopost_queue', tx`DELETE FROM autopost_queue WHERE user_id = ${K} OR (user_id = ${root} AND dest_channel = ${channelId} AND status = 'draft') RETURNING 1`);
    await del('posts', tx`DELETE FROM posts WHERE user_id = ${K} RETURNING 1`);
    await del('deals_cache', tx`DELETE FROM deals_cache WHERE user_id = ${K} RETURNING 1`);
    await del('emoji_ids', tx`DELETE FROM emoji_ids WHERE user_id = ${K} RETURNING 1`);
    await del('tags', tx`DELETE FROM tags WHERE user_id = ${K} RETURNING 1`);
    for (const t of ['layouts', 'templates', 'keyboards']) await del(t, nonCondivisi(t));
    await del('custom_posts', tx`DELETE FROM custom_posts WHERE user_id = ${K} RETURNING 1`);
    await del('tg_monitor_channels', tx`DELETE FROM tg_monitor_channels WHERE user_id = ${K} OR (user_id = ${root} AND dest_channel = ${channelId}) RETURNING 1`);
    await del('quizzes', tx`DELETE FROM quizzes WHERE user_id IN (${root}, ${K}) AND channel_id = ${channelId} RETURNING 1`);
    await del('published_posts', tx`DELETE FROM published_posts WHERE user_id = ${K}
      OR (user_id = ${root} AND (chat_id::text = ${channelId} OR dest_channel = ${channelId})) RETURNING 1`);
    return { trovato: true, condiviso: false, profiloEliminato, righe };
  });
  if (esito.trovato) nuovaGenerazione(root, channelId);   // i lavori partiti prima non possono più scrivere
  return esito;
}

/** Admin: consente di nuovo un canale eliminato (toglie il segno); il canale riparte senza dati vecchi. */
export async function riammettiCanale(db: Db, root: string, channelId: string): Promise<boolean> {
  const r = await db`UPDATE settings SET data = (CASE WHEN jsonb_typeof(data) = 'object' THEN data WHEN jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) = '{' THEN (data #>> '{}')::jsonb ELSE '{}'::jsonb END) #- ${['canaliEliminati', channelId]}::text[], updated_at = NOW()
    WHERE user_id = ${root} AND ((CASE WHEN jsonb_typeof(data) = 'object' THEN data WHEN jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) = '{' THEN (data #>> '{}')::jsonb ELSE '{}'::jsonb END) -> 'canaliEliminati') ? ${channelId} RETURNING 1`;
  return r.length > 0;
}
