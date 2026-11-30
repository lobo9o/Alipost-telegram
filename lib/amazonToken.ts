// Token Amazon Creators API condiviso, con cache per credenziale.
//
// Documentazione Amazon (best-programming-practices / error-codes):
//  - il token vale 1 ora (expires_in: 3600)
//  - va chiesto di nuovo solo vicino alla scadenza, non a ogni chiamata
//  - va condiviso tra tutte le richieste che usano lo stesso Client ID
//  - 401 TokenExpired / InvalidToken → chiedere un nuovo token
//
// Il bot gira in un solo processo (pm2 instances: 1), quindi una cache in memoria basta.
// Ogni credenziale (versione + client id + secret) ha la sua voce: account diversi non
// condividono mai il token. Né credenziali né token vengono mai scritti nei log: per
// distinguere gli account si usa un'impronta (sha256 del client id, 8 caratteri).

import crypto from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GestoreAmazon, leggiRetryAfter, type PrioritaRichiesta } from './amazonGestore.js';
import { prioritaCorrente } from './amazonContesto.js';
import { upstreamDetail } from './redact.js';

export const TOKEN_ENDPOINTS: Record<string, string> = {
  '2.1': 'https://creatorsapi.auth.us-east-1.amazoncognito.com/oauth2/token',
  '2.2': 'https://creatorsapi.auth.eu-south-2.amazoncognito.com/oauth2/token',
  '2.3': 'https://creatorsapi.auth.us-west-2.amazoncognito.com/oauth2/token',
  '3.1': 'https://api.amazon.com/auth/o2/token',
  '3.2': 'https://api.amazon.co.uk/auth/o2/token',
  '3.3': 'https://api.amazon.co.jp/auth/o2/token',
};

/** Rinnova quando mancano meno di 5 minuti: una richiesta lunga non parte con un token in scadenza. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
/**
 * Pausa prima delle chiamate nei punti che PRIMA chiedevano un token nuovo a ogni richiesta
 * (prodotto, controllo prezzi, aggiornamento prezzi). La richiesta del token durava ~300 ms
 * sul Pi e distanziava le GetItems: senza questa pausa partirebbero più fitte, con il rischio
 * di più 429 (TPS) e più ripieghi sullo scraping. Così il ritmo verso Amazon resta quello di
 * prima. Si può ridurre in seguito (env CREATORS_PACING_MS) guardando i contatori 429.
 */
export const LEGACY_PACING_MS = Math.max(0, Number(process.env.CREATORS_PACING_MS ?? 300) || 0);
/** Usato solo se Amazon non restituisce expires_in. */
const DEFAULT_TTL_S = 3600;
/** Limite per la richiesta del token: senza, una richiesta appesa bloccherebbe tutte quelle in attesa dello stesso rinnovo. */
export const TOKEN_TIMEOUT_MS = Math.max(1000, Number(process.env.CREATORS_TOKEN_TIMEOUT_MS ?? 10_000) || 10_000);

type Cred = { credentialId: string; credentialSecret: string; version: string };
type Entry = { cred: Cred; fp: string; token: string; expiresAt: number };

const cache = new Map<string, Entry>();
/** Voci scadute da più di 1 h rimosse (es. credenziali ruotate); al massimo MAX_VOCI credenziali in memoria. */
export const MAX_VOCI = 100;
let ultimaPulizia = 0;
function pulisci(): void {
  const ora = Date.now();
  if (ora - ultimaPulizia < 60_000 && cache.size <= MAX_VOCI) return;
  ultimaPulizia = ora;
  for (const [k, e] of cache) if (e.expiresAt < ora - 3_600_000) cache.delete(k);
  for (const [t, scade] of scadenzaToken) if (scade < ora - 3_600_000 || !cache.has(tokenOwner.get(t) ?? '')) { scadenzaToken.delete(t); tokenOwner.delete(t); }
  if (cache.size > MAX_VOCI) {
    const ordinate = [...cache.entries()].sort((x, y) => x[1].expiresAt - y[1].expiresAt);
    for (const [k] of ordinate.slice(0, cache.size - MAX_VOCI)) cache.delete(k);
    for (const [t] of scadenzaToken) if (!cache.has(tokenOwner.get(t) ?? '')) { scadenzaToken.delete(t); tokenOwner.delete(t); }
  }
}
/** Solo per i test: numero di credenziali e token in memoria. */
export function _dimensioniCache() { return { voci: cache.size, token: tokenOwner.size, inCorso: inflight.size }; }
const inflight = new Map<string, Promise<Entry>>();
/** token → chiave credenziale: permette a creatorsFetch di rinnovare token passati come stringa. Dopo un rinnovo il token
 *  vecchio resta associato alla credenziale (una richiesta partita prima del rinnovo usa così il token nuovo); le associazioni
 *  vecchie vengono rimosse dalla pulizia quando la loro scadenza è passata da più di 1 h. */
const tokenOwner = new Map<string, string>();
const scadenzaToken = new Map<string, number>();

// ── Contatori (solo numeri, per impronta credenziale) ────────────────────────
type OpStats = { ok: number; throttled: number; unauthorized: number; errors: number; retries: number };
type Stats = {
  tokenRequests: number; tokenCacheHits: number; tokenShared: number; tokenErrors: number;
  authRefreshes: number; ops: Record<string, OpStats>;
};
const stats = new Map<string, Stats>();
let statsSince = Date.now();

function statsFor(fp: string): Stats {
  let s = stats.get(fp);
  if (!s) {
    s = { tokenRequests: 0, tokenCacheHits: 0, tokenShared: 0, tokenErrors: 0, authRefreshes: 0, ops: {} };
    stats.set(fp, s);
  }
  return s;
}
function opFor(fp: string, op: string): OpStats {
  const s = statsFor(fp);
  return (s.ops[op] ??= { ok: 0, throttled: 0, unauthorized: 0, errors: 0, retries: 0 });
}

export function fingerprint(credentialId: string): string {
  return crypto.createHash('sha256').update(credentialId || '').digest('hex').slice(0, 8);
}

function keyOf(c: Cred): string {
  return crypto.createHash('sha256')
    .update(`${c.version}\0${c.credentialId}\0${c.credentialSecret}`)
    .digest('hex');
}

async function requestToken(c: Cred): Promise<{ token: string; ttlS: number }> {
  const tokenUrl = TOKEN_ENDPOINTS[c.version];
  if (!tokenUrl) throw new Error(`Versione credenziale non supportata: ${c.version}`);
  let res: Response;
  if (c.version.startsWith('2')) {
    const basic = Buffer.from(`${c.credentialId}:${c.credentialSecret}`).toString('base64');
    res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${basic}` },
      body: 'grant_type=client_credentials&scope=creatorsapi%2Fdefault',
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } else {
    res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: c.credentialId,
        client_secret: c.credentialSecret,
        scope: 'creatorsapi::default',
      }).toString(),
      // LWA (v3.x): form-urlencoded come product.ts e _priceCheck.ts, che lo usano con successo ogni giorno
      // (il vecchio price-check delle 09:00 in posts/index.ts mandava JSON: unificato qui)
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  }
  const text = await res.text();
  // Mai registrare la risposta: con status 200 contiene il token di accesso (solo campi descrittivi dell'errore)
  if (!res.ok) throw new Error(`Token Amazon (${res.status})${upstreamDetail(text)}`);
  let data: { access_token?: string; expires_in?: number };
  try { data = JSON.parse(text); } catch { throw new Error('Token Amazon: risposta non JSON'); }
  if (!data.access_token) throw new Error('Token Amazon: risposta senza access_token');
  return { token: data.access_token, ttlS: Number(data.expires_in) > 0 ? Number(data.expires_in) : DEFAULT_TTL_S };
}

async function entryFor(c: Cred, opts: { forceRefresh?: boolean; rifiutato?: string } = {}): Promise<Entry> {
  const key = keyOf(c);
  const fp = fingerprint(c.credentialId);
  const s = statsFor(fp);
  pulisci();
  const cur = cache.get(key);
  // Dopo un 401 si rinnova solo se in cache c'è ancora il token rifiutato: se un'altra richiesta l'ha già rinnovato,
  // si usa quello nuovo (più 401 contemporanei → un solo rinnovo)
  const forza = !!opts.forceRefresh && (!opts.rifiutato || cur?.token === opts.rifiutato);
  if (!forza && cur && cur.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    s.tokenCacheHits++;
    return cur;
  }
  // Richieste contemporanee per la stessa credenziale aspettano lo stesso rinnovo
  const pending = inflight.get(key);
  if (pending) { s.tokenShared++; return pending; }

  const p = (async () => {
    s.tokenRequests++;
    try {
      const { token, ttlS } = await requestToken(c);
      const entry: Entry = { cred: c, fp, token, expiresAt: Date.now() + ttlS * 1000 };
      cache.set(key, entry);
      tokenOwner.set(token, key);
      scadenzaToken.set(token, entry.expiresAt);
      if (cache.size > MAX_VOCI) pulisci();
      return entry;
    } catch (e) {
      s.tokenErrors++;
      throw e;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

/** Token valido per la credenziale (dalla cache se mancano più di 5 minuti alla scadenza). */
export async function getCreatorsToken(credentialId: string, credentialSecret: string, version: string): Promise<string> {
  // AMAZON_TOKEN_CACHE spento (predefinito, come la produzione attuale): un token nuovo a ogni richiesta.
  if (!cacheTokenAttiva()) return (await entryFor({ credentialId, credentialSecret, version }, { forceRefresh: true })).token;
  return (await entryFor({ credentialId, credentialSecret, version })).token;
}

/** Scarta il token in cache di questa credenziale (il prossimo uso ne chiederà uno nuovo). */
export function invalidateCreatorsToken(credentialId: string, credentialSecret: string, version: string): void {
  const key = keyOf({ credentialId, credentialSecret, version });
  cache.delete(key);
  for (const [t, k] of tokenOwner) if (k === key) { tokenOwner.delete(t); scadenzaToken.delete(t); }
}

/**
 * fetch verso creatorsapi.amazon con il token di `init.headers.Authorization`.
 * - Se il token è della cache e sta per scadere, lo sostituisce con quello rinnovato
 *   (serve ai job lunghi che ricevono il token una volta sola, es. deals-cache).
 * - Su 401 rinnova il token e ripete la richiesta UNA volta.
 * - Conta esiti per operazione, senza registrare nulla di sensibile.
 */
export async function creatorsFetch(
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
  op: string,
  opts: { pacingMs?: number; priorita?: PrioritaRichiesta } = {},
): Promise<Response> {
  if (!gestoreAttivo()) return creatorsFetchDiretto(url, init, op, opts);
  // Gestore centralizzato: priorità, ritmo per account (impronta della credenziale), 429/Retry-After, timeout.
  // La pausa fissa LEGACY_PACING_MS non serve più: il ritmo lo decide il gestore.
  const priorita = opts.priorita ?? prioritaCorrente() ?? (op === 'searchItems' ? 'fondo' : 'recente');
  const auth = init.headers['Authorization'] ?? '';
  const passed = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const ownerKey = tokenOwner.get(passed);
  // Gruppo di quota: per negozio (partner tag della richiesta), così più credenziali dello stesso negozio non ricevono quote
  // indipendenti per errore; AMAZON_QUOTA_GRUPPI può unire tag o impronte diversi dello stesso account.
  let tagRichiesta = '';
  try { tagRichiesta = String(JSON.parse(init.body ?? '{}')?.partnerTag ?? ''); } catch { tagRichiesta = ''; }
  const account = tagRichiesta ? `tag:${tagRichiesta}` : ((ownerKey ? cache.get(ownerKey)?.fp : undefined) ?? 'sconosc');
  let risposta: Response | null = null;
  let ultimoTentativo = 0;
  await gestore().esegui(account, priorita, async signal => {
    const mio = ++ultimoTentativo;
    // nuovo tentativo dopo 429/5xx: la risposta precedente non serve più → corpo rilasciato (niente connessioni appese)
    if (risposta) { const vecchia: Response = risposta; risposta = null; await vecchia.body?.cancel().catch(() => {}); }
    const r = await creatorsFetchDiretto(url, init, op, { signal });
    // risposta tardiva di un tentativo precedente (scaduto): scartata, non sostituisce mai quella del tentativo in corso
    if (mio !== ultimoTentativo) { await r.body?.cancel().catch(() => {}); return { status: r.status }; }
    risposta = r;
    let retryAfterS: number | undefined;
    if (r.status === 429) {
      retryAfterS = leggiRetryAfter(r.headers.get('retry-after'));                      // secondi o data HTTP
      if (retryAfterS == null) { const b = await r.clone().json().catch(() => null) as any; const v = Number(b?.retryAfterSeconds ?? b?.RetryAfterSeconds); if (Number.isFinite(v) && v > 0) retryAfterS = v; }
    }
    return { status: r.status, retryAfterS };
  }).catch(async e => { if (risposta) await (risposta as Response).body?.cancel().catch(() => {}); throw e; });
  return risposta!;
}

// ── Interruttori: tutti SPENTI per impostazione predefinita (= produzione attuale). Attivazione progressiva consigliata:
//    1) AMAZON_TOKEN_CACHE=on  2) AMAZON_GESTORE=on  3) AMAZON_RAGGRUPPA=on (efficace solo con il gestore attivo)
//    4) PREZZI_FREQUENZA_ADATTIVA=on. Ognuno si spegne da solo senza toccare gli altri.
const acceso = (v: string | undefined) => ['on', '1', 'true', 'si', 'sì'].includes(String(v ?? '').trim().toLowerCase());
let _gestore: GestoreAmazon | null = null;
export const gestoreAttivo = () => acceso(process.env.AMAZON_GESTORE);
// La cache dei token toglie la pausa implicita della richiesta del token: senza gestore le chiamate diventano più fitte e i
// 429 aumentano (simulazione: 684 → 1.118 al giorno). Per questo è efficace solo con il gestore attivo.
let avvisoCache = false;
export const cacheTokenAttiva = () => {
  if (String(process.env.AMAZON_TOKEN_CACHE ?? '') === 'solo-test') return true;   // prove del solo modulo token
  if (!acceso(process.env.AMAZON_TOKEN_CACHE)) return false;
  if (gestoreAttivo()) return true;
  if (!avvisoCache) { avvisoCache = true; console.warn('[amazon] AMAZON_TOKEN_CACHE ignorato: richiede AMAZON_GESTORE=on'); }
  return false;
};
const jsonEnv = (v: string | undefined) => { try { return v ? JSON.parse(v) : undefined; } catch { console.warn('[amazon] configurazione JSON non valida, ignorata'); return undefined; } };
export function gestore(): GestoreAmazon {
  if (!_gestore) {
    const perAccount = jsonEnv(process.env.AMAZON_TPS_PER_ACCOUNT) as Record<string, number> | undefined;
    const gruppi = (jsonEnv(process.env.AMAZON_QUOTA_GRUPPI) ?? {}) as Record<string, string>;   // { "impronta": "gruppo" }
    const g = new GestoreAmazon({
      // TPD: 8.640 (limite iniziale documentato) per gruppo, salvo AMAZON_TPD; AMAZON_TPD=0 lo disattiva esplicitamente
      tpdPredefinito: process.env.AMAZON_TPD === '0' ? undefined : (Number(process.env.AMAZON_TPD) > 0 ? Number(process.env.AMAZON_TPD) : 8640),
      tpdPerAccount: jsonEnv(process.env.AMAZON_TPD_PER_ACCOUNT),
      gruppoQuota: a => gruppi[a] ?? a,   // predefinito: un gruppo per credenziale (oggi una per negozio); AMAZON_QUOTA_GRUPPI per unirle
      tpsPredefinito: Math.max(0.1, Number(process.env.AMAZON_TPS ?? 1) || 1),     // 1 TPS = limite iniziale documentato
      tpsPerAccount: perAccount,                                                   // { "impronta": tps } se noto
      tpsGlobale: Number(process.env.AMAZON_TPS_GLOBALE) > 0 ? Number(process.env.AMAZON_TPS_GLOBALE) : undefined,
      maxInCorsoPerAccount: 1,
    });
    caricaQuote(g);
    _gestore = g;
  }
  return _gestore;
}

// ── Conteggio giornaliero (TPD) su file: sopravvive ai riavvii del bot e del Raspberry (perdita massima: l'ultimo minuto) ──
const fileQuote = () => process.env.AMAZON_QUOTE_FILE || path.join(process.cwd(), '.dati', 'amazon-quote.json');
const OGNI_MS = 15_000;   // salvataggio ogni 15 s: dopo un arresto improvviso mancano al massimo 15 s di invii (coperti dal margine)
export const statoQuote = { salvataggiFalliti: 0, ultimoErrore: 0, caricamento: 'non-caricato' as 'non-caricato' | 'ok' | 'copia' | 'assente' | 'danneggiato' };
export function salvaQuote(g: GestoreAmazon | null = _gestore) {
  if (!g) return;
  try {
    const p = fileQuote(); fs.mkdirSync(path.dirname(p), { recursive: true }); const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ salvato: Date.now(), tps: Math.max(0.1, Number(process.env.AMAZON_TPS ?? 1) || 1), quote: g.istantaneaQuote() }), { mode: 0o600 });
    try { fs.copyFileSync(p, `${p}.bak`); } catch { /* primo salvataggio */ }
    fs.renameSync(tmp, p);
  } catch (e: any) {
    statoQuote.salvataggiFalliti++;
    if (Date.now() - statoQuote.ultimoErrore > 10 * 60_000) { statoQuote.ultimoErrore = Date.now(); console.error(`[amazon] conteggio giornaliero NON salvato (${e?.message}): continua in memoria; dopo un riavvio si userà la modalità prudente`); }
  }
}
function leggiQuote(p: string): { salvato: number; tps: number; quote: any } | 'assente' | 'danneggiato' {
  let t: string; try { t = fs.readFileSync(p, 'utf8'); } catch { return 'assente'; }
  try { const d = JSON.parse(t); if (d && typeof d.quote === 'object' && Number.isFinite(d.salvato)) return d; } catch {}
  return 'danneggiato';
}
function caricaQuote(g: GestoreAmazon) {
  const p = fileQuote();
  let d = leggiQuote(p); statoQuote.caricamento = 'ok';
  if (typeof d !== 'object') {
    const b = leggiQuote(`${p}.bak`);
    if (typeof b === 'object') { statoQuote.caricamento = 'copia'; console.warn(`[amazon] file delle quote ${d}: uso la copia precedente`); d = b; }
    else if (d === 'assente' && b !== 'assente') d = 'danneggiato';   // copia presente ma illeggibile: non si riparte da zero
  }
  if (typeof d === 'object') {
    g.ripristinaQuote(d.quote);
    // margine per gli invii fatti dopo l'ultimo salvataggio e mai scritti (arresto improvviso): al massimo OGNI_MS al ritmo massimo
    const nonSalvatiS = Math.min(OGNI_MS, Math.max(0, Date.now() - d.salvato)) / 1000;
    for (const gruppo of Object.keys(d.quote)) g.aggiungiUsati(gruppo, nonSalvatiS * (d.tps || 1));
  } else if (d === 'assente' && statoQuote.caricamento === 'ok') {
    statoQuote.caricamento = 'assente';
    console.warn('[amazon] nessun conteggio giornaliero salvato: si parte da zero (prima attivazione del gestore o file rimosso)');
  } else {
    // file e copia illeggibili: la quota NON si azzera in silenzio → modalità prudente: metà del TPD considerata già usata per 24 h
    statoQuote.caricamento = 'danneggiato';
    console.error('[amazon] conteggio giornaliero illeggibile (file e copia): modalità prudente, metà della quota giornaliera considerata già usata');
    (g as any).o.usoIniziale = (a: string) => ((g as any).o.tpdPerAccount?.[a] ?? (g as any).o.tpdPredefinito ?? 0) / 2;
  }
  const t = setInterval(() => salvaQuote(g), OGNI_MS); (t as any).unref?.();
  process.once('exit', () => salvaQuote(g));
}
export function metricheGestore() { return _gestore ? _gestore.metriche() : {}; }

async function creatorsFetchDiretto(
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
  op: string,
  opts: { pacingMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  if (opts.pacingMs && opts.pacingMs > 0) await new Promise(r => setTimeout(r, opts.pacingMs));
  const auth = init.headers['Authorization'] ?? '';
  const passed = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const ownerKey = tokenOwner.get(passed);
  let entry = ownerKey ? cache.get(ownerKey) : undefined;
  if (entry && entry.expiresAt - Date.now() <= REFRESH_MARGIN_MS) {
    entry = await entryFor(entry.cred).catch(() => entry);
  }
  const fp = entry?.fp ?? 'sconosc';
  const send = (token: string) => fetch(url, {
    method: init.method ?? 'POST',
    headers: { ...init.headers, 'Authorization': `Bearer ${token}` },
    body: init.body,
    signal: opts.signal,
  });

  let res: Response;
  try {
    res = await send(entry?.token ?? passed);
  } catch (e) {
    opFor(fp, op).errors++;
    throw e;
  }
  if (res.status === 401 && entry) {
    opFor(fp, op).unauthorized++;
    statsFor(fp).authRefreshes++;
    await res.body?.cancel().catch(() => {});   // risposta 401 scartata: corpo rilasciato prima di ripetere
    const fresh = await entryFor(entry.cred, { forceRefresh: true, rifiutato: entry.token }).catch(() => null);
    if (fresh) {
      try { res = await send(fresh.token); } catch (e) { opFor(fp, op).errors++; throw e; }
    }
  }
  const o = opFor(fp, op);
  if (res.ok) o.ok++;
  else if (res.status === 429) o.throttled++;
  else if (res.status === 401) o.unauthorized++;
  else o.errors++;
  return res;
}

/** Da chiamare quando il chiamante ripete una richiesta (es. backoff su 429). */
export function noteCreatorsRetry(credentialId: string, op: string): void {
  opFor(fingerprint(credentialId), op).retries++;
}

export function getCreatorsStats() {
  return { since: new Date(statsSince).toISOString(), byCredential: Object.fromEntries(stats) };
}

export function resetCreatorsStats(): void {
  stats.clear();
  statsSince = Date.now();
}

function formatStats(): string[] {
  const lines: string[] = [];
  for (const [fp, s] of stats) {
    const ops = Object.entries(s.ops)
      .map(([op, o]) => `${op}: ok=${o.ok} 429=${o.throttled} 401=${o.unauthorized} err=${o.errors} retry=${o.retries}`)
      .join(' | ');
    lines.push(`[amazon-stats] client=${fp} token: nuovi=${s.tokenRequests} cache=${s.tokenCacheHits} condivisi=${s.tokenShared} errori=${s.tokenErrors} rinnovi401=${s.authRefreshes} | ${ops || '-'}`);
  }
  return lines;
}

// Riepilogo ogni ora e azzeramento a mezzanotte (ora del Pi): i contatori restano giornalieri.
let lastDay = new Date().getDate();
const timer = setInterval(() => {
  const lines = formatStats();
  const since = new Date(statsSince).toISOString().slice(11, 16);
  for (const l of lines) console.log(`${l} (dalle ${since})`);
  const today = new Date().getDate();
  if (today !== lastDay) { lastDay = today; resetCreatorsStats(); }
}, 60 * 60_000);
timer.unref?.();

/** Solo per test e simulazioni: gestore con orologio virtuale, azzeramento della cache. */
export function _impostaGestore(g: GestoreAmazon | null) { _gestore = g; }
export function _azzeraCacheToken() { cache.clear(); tokenOwner.clear(); scadenzaToken.clear(); inflight.clear(); stats.clear(); }
