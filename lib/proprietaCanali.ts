// Isolamento fra utenti sui canali Telegram. Il bot è amministratore dei canali di TUTTI gli utenti: un canale o un messaggio
// indicato dal client (Mini App) va accettato solo se
//   1) è configurato nelle impostazioni dell'utente (profilo principale o secondari), e
//   2) l'utente Telegram autenticato ne è creatore o amministratore (verificato con getChatMember, in cache).
// Per un messaggio: deve anche essere registrato in published_posts a nome di uno dei profili dell'utente.
// Tre esiti: 'consentito' · 'negato' · 'sconosciuto' (Telegram o database non raggiungibili → l'operazione non parte).
// Le richieste interne del processo (Monitor, timer) non passano di qui: usano configurazioni già verificate.

type Db = any;
export type Esito = 'consentito' | 'negato' | 'sconosciuto';

const leggi = (d: unknown): Record<string, any> => {
  if (typeof d === 'string') { try { return JSON.parse(d); } catch { return {}; } }
  return d && typeof d === 'object' ? d as Record<string, any> : {};
};
export const radiceDi = (userId: string) => String(userId).split(':')[0];
/** Id Telegram dell'utente (senza eventuale USER_SUFFIX dell'istanza di sviluppo). */
export function idTelegram(userId: string): number | null {
  const r = radiceDi(userId); const suf = process.env.USER_SUFFIX || '';
  const n = Number(suf && r.endsWith(suf) ? r.slice(0, -suf.length) : r);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// ── cache delle verifiche Telegram (limitata) ──
const MAX = 2000;
const cacheAdmin = new Map<string, { esito: Exclude<Esito, 'sconosciuto'>; scade: number }>();
const cacheId = new Map<string, { id: string | null; scade: number }>();
function metti<K, V>(m: Map<K, V>, k: K, v: V) { if (!m.has(k) && m.size >= MAX) m.delete(m.keys().next().value as K); m.set(k, v); }

async function telegram(metodo: string, corpo: Record<string, unknown>): Promise<{ ok: boolean; result?: any; error_code?: number; description?: string } | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN; if (!token) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${metodo}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo), redirect: 'error', signal: AbortSignal.timeout(8000) });
    return await r.json() as any;
  } catch { return null; }
}

/** L'utente Telegram è creatore o amministratore del canale? */
export async function utenteAmministra(chat: string, tgUserId: number): Promise<Esito> {
  const k = `${chat}|${tgUserId}`; const c = cacheAdmin.get(k);
  if (c && c.scade > Date.now()) return c.esito;
  const r = await telegram('getChatMember', { chat_id: chat, user_id: tgUserId });
  if (!r) return 'sconosciuto';
  if (r.ok) {
    const esito = ['creator', 'administrator'].includes(String(r.result?.status)) ? 'consentito' : 'negato';
    metti(cacheAdmin, k, { esito, scade: Date.now() + (esito === 'consentito' ? 10 : 1) * 60_000 }); return esito;
  }
  // 400 (chat o utente inesistenti, bot non membro) = negato; 429/5xx = non verificabile
  if (r.error_code === 400 || r.error_code === 403) { metti(cacheAdmin, k, { esito: 'negato', scade: Date.now() + 60_000 }); return 'negato'; }
  return 'sconosciuto';
}

/** Id numerico di un canale indicato per @username (cache 1 h); null se non risolvibile. */
async function idNumerico(handle: string): Promise<string | null | undefined> {
  const c = cacheId.get(handle); if (c && c.scade > Date.now()) return c.id;
  const r = await telegram('getChat', { chat_id: handle }); if (!r) return undefined;
  const id = r.ok ? String(r.result?.id) : null; metti(cacheId, handle, { id, scade: Date.now() + 3600_000 }); return id;
}

/** Il canale è configurato per questo utente? Confronto anche fra @username configurato e id numerico (es. chat_id di Telegram). */
export async function canaleConfigurato(db: Db, userId: string, chat: string): Promise<boolean | undefined> {
  const root = radiceDi(userId); const ch = String(chat).trim();
  const righe = await db`SELECT user_id, data FROM settings WHERE user_id = ${root} OR split_part(user_id, ':', 1) = ${root}`;
  const tutti = new Set<string>();
  for (const r of righe) { const uid = String(r.user_id); if (uid.includes(':')) tutti.add(uid.split(':').slice(1).join(':')); for (const c of leggi(r.data).channels ?? []) tutti.add(String(c)); }
  if (tutti.has(ch)) return true;
  if (/^-?\d+$/.test(ch)) for (const h of tutti) if (h.startsWith('@')) { const id = await idNumerico(h); if (id === undefined) return undefined; if (id === ch) return true; }
  return false;
}

/** Canale indicato dal client (pubblicazione, bozza, post personalizzato, quiz, destinazione del Monitor). */
export async function verificaCanale(db: Db, userId: string, chat: string | null | undefined): Promise<Esito> {
  if (!chat) return 'negato';
  const tg = idTelegram(userId); if (!tg) return 'negato';
  let conf: boolean | undefined;
  try { conf = await canaleConfigurato(db, userId, String(chat)); } catch { return 'sconosciuto'; }
  if (conf === undefined) return 'sconosciuto';
  if (!conf) return 'negato';
  return utenteAmministra(String(chat), tg);
}

/** Messaggio indicato dal client (modifica, chiusura manuale): registrato a nome dell'utente + canale suo. */
export async function verificaMessaggio(db: Db, userId: string, chatId: string | number, messageId: string | number): Promise<Esito> {
  const root = radiceDi(userId);
  let reg: any[];
  try { reg = await db`SELECT 1 FROM published_posts WHERE (user_id = ${root} OR user_id LIKE ${root + ':%'}) AND chat_id::text = ${String(chatId)} AND message_id::text = ${String(messageId)} LIMIT 1`; }
  catch { return 'sconosciuto'; }
  if (!reg.length) return 'negato';
  const tg = idTelegram(userId); if (!tg) return 'negato';
  return utenteAmministra(String(chatId), tg);
}

/** Canali nuovi in un salvataggio delle impostazioni: l'utente deve amministrarli tutti. Restituisce il primo non consentito. */
export async function primoCanaleNonAmministrato(userId: string, nuovi: string[]): Promise<{ canale: string; esito: Esito } | null> {
  const tg = idTelegram(userId); if (!tg) return nuovi.length ? { canale: nuovi[0], esito: 'negato' } : null;
  for (const c of nuovi) { const e = await utenteAmministra(String(c), tg); if (e !== 'consentito') return { canale: c, esito: e }; }
  return null;
}

/** Risposta HTTP standard per un esito negativo. */
export function rifiuta(res: any, esito: Esito, cosa = 'canale') {
  if (esito === 'sconosciuto') res.status(503).json({ error: `Verifica del ${cosa} non riuscita, riprova fra poco` });
  else res.status(403).json({ error: `Operazione non consentita: ${cosa} non appartenente al tuo profilo` });
}
export function _azzera() { cacheAdmin.clear(); cacheId.clear(); }
