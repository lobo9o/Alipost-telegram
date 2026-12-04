import sql from '../../lib/db.js';
import { statoProfilo, firmaGenerazione } from '../../lib/canaliConfigurati.js';
import * as Sospesi from '../../lib/monitorSospesi.js';
import { internalHeaders } from '../../lib/internalAuth.js';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage } from 'telegram/events/index.js';
import { resolveAmazonCredsFrom } from '../../lib/amazonCreds.js';
import { minutiRoma, inFascia } from '../../lib/fasce.js';
const avvisiCredenziali = new Map<string, number>();

const PRODUCT_URL_RE = /https?:\/\/(?:[a-z0-9-]+\.)*(?:amazon\.[a-z.]+|amzn\.to|amzn\.eu|amzlink\.to|aliexpress\.com|s\.click\.aliexpress\.com|a\.aliexpress\.com)[^\s<>"')]+/gi;

// I link "nascosti" (MessageEntityTextUrl, es. "👉 APRI SU AMAZON" con URL dietro) non compaiono
// in msg.message: senza di loro la divisione in sezioni per URL dei post multi-prodotto fallisce
// e ogni prodotto riceve il testo intero (→ stesso coupon per tutti). Inseriamo l'URL subito dopo
// il testo del link, così indexOf(url) trova la posizione reale. Gli offset Telegram sono in
// unità UTF-16, come gli indici delle stringhe JS. Si procede dall'ultimo per non spostare gli offset.
function injectEntityUrls(text: string, entities: any[] | undefined): string {
  if (!entities?.length) return text;
  const withUrl = entities
    .filter(e => (e.url ?? e.href) && typeof e.offset === 'number' && typeof e.length === 'number')
    .sort((a, b) => b.offset - a.offset);
  let out = text;
  for (const e of withUrl) {
    const url: string = e.url ?? e.href;
    if (text.includes(url)) continue;
    const end = e.offset + e.length;
    if (end > out.length) continue;
    out = out.slice(0, end) + ` (${url})` + out.slice(end);
  }
  return out;
}

// Errori di prezzo nel testo sorgente (C2, 30/11). Regole precedenti conservate; in più:
//  · "errore" e "errori" (prima "errori?" riconosceva solo "errori" e "error", non "Errore di prezzo"),
//  · separatori decorativi fra le parole (spazi, trattini, punti, asterischi, emoji),
//  · frasi che lo negano esplicitamente ("non è un errore di prezzo", "nessun errore di prezzo") ignorate.
const SEP = "[\\s\\-_.*·•|/\\\\~]*(?:\\p{Extended_Pictographic}|\\uFE0F|\\u200D|[\\s\\-_.*·•|/\\\\~])*";
const ERR_PAROLA = `error[ei]`;
const PRICE_ERROR_RE = new RegExp([
  `${ERR_PAROLA}${SEP}(?:di|del|sul|nel)${SEP}prezzo`, `${ERR_PAROLA}${SEP}prezzo`, `altri${SEP}\\d*${SEP}${ERR_PAROLA}`,
  `prezzo${SEP}errato`, `prezzo${SEP}sbagliato`, `prezzo${SEP}anomalo`, `anomalia${SEP}(?:di${SEP})?prezzo`,
  `probabile${SEP}errore`, `possibile${SEP}errore`, `sembra${SEP}(?:un${SEP})?errore`, `forse${SEP}(?:un${SEP})?errore`, `potrebbe${SEP}essere${SEP}(?:un${SEP})?errore`,
  `glitch${SEP}(?:di${SEP})?prezzo`, `prezzo${SEP}glitch`, `price${SEP}error`, `pricing${SEP}error`, `price${SEP}glitch`, `price${SEP}mistake`, `errore!`,
].join('|'), 'giu');
const NEGAZIONE_RE = /(?:\bnon\s+(?:è|e'|e’|sia|si\s+tratta\s+di|si\s+tratta|c'è|c’è)|\bnessun[oa]?|\bniente|\bnon\s+un|\bno\b|\bnot\s+an?|\bisn'?t\s+an?)\s*(?:\s+(?:un|uno|una|di|il|un'|alcun[oa]?))*\s*$/i;
export function rilevaErrorePrezzo(testo: string): boolean {
  const t = String(testo ?? '');
  for (const m of t.matchAll(PRICE_ERROR_RE)) {
    const prima = t.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0).replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ');
    if (!NEGAZIONE_RE.test(prima)) return true;
  }
  return false;
}
export const _regolaErroriPrecedente = '/errori?\\s+di\\s+prezzo|errori?\\s+del\\s+prezzo|errori?\\s+sul\\s+prezzo|errori?\\s+nel\\s+prezzo|errori?\\s+prezzo|altri\\s+\\d*\\s*errori?|prezzo\\s+errato|prezzo\\s+sbagliato|prezzo\\s+anomalo|anomalia\\s+(?:di\\s+)?prezzo|probabile\\s+errore|possibile\\s+errore|sembra\\s+(?:un\\s+)?errore|forse\\s+(?:un\\s+)?errore|potrebbe\\s+essere\\s+(?:un\\s+)?errore|glitch\\s+(?:di\\s+)?prezzo|prezzo\\s+glitch|price\\s+error|pricing\\s+error|price\\s+glitch|price\\s+mistake|errore!/i';

function extractCouponFromText(text: string): { couponCode: string; textPrice: number; textOriginalPrice: number; textCountry: string } {
  // Coupon: "Coupon: ZSCADDR6" / "Coupon Sconto: SSIT12" / "✂️ Coupon➡️ H45Z8AJZ" / "codice: X" / "✂ ABCD1234"
  // I codici coupon Amazon reali contengono sempre almeno una cifra (SSIT12, H45Z8AJZ, ZSCADDR6).
  // Lookahead: la cifra deve essere DENTRO il token catturato, non solo da qualche parte dopo.
  // Esempio: "🎟️ Coupon: ITTP30" — (?=.*\d) matchava "Coupon" perché "30" era dopo → produceva "COUPON".
  // Con (?=[A-Za-z0-9]{0,19}\d) il lookahead fallisce su "Coupon" (non contiene cifre proprie).
  const COUPON_RE = /(?=[A-Za-z0-9]{0,19}\d)[A-Za-z0-9]{4,20}/; // la cifra deve stare nel token
  // Keyword esplicito (es. "🎟 Coupon Sconto: IFPFLYZQ"): accetta anche codici senza cifre
  // perché il contesto "coupon:" è sufficiente a escludere falsi positivi.
  // \W{0,5} prima del keyword consuma emoji come 🎟 che precedono "Coupon" (prima era \s* che le ignorava).
  const COUPON_RE_KEYWORD = /(?=[A-Za-z0-9]{0,19}\d)[A-Za-z0-9]{4,20}|[A-Za-z]{5,20}/;
  // Il keyword deve essere a inizio riga (flag 'm') — evita di matchare "Codice IH8226" nei titoli prodotto
  // Seconda regex: \W* invece di \s* per consumare il variation selector U+FE0F dopo emoji (es. 🎟️)
  const couponM =
    text.match(new RegExp(`(?:^|[\\n\\r])\\W{0,5}(?:coupon|codice|code|promo)(?:\\s+(?:sconto|discount|promo|codice|code)\\b)?\\W{0,10}(${COUPON_RE_KEYWORD.source})`, 'im')) ??
    text.match(new RegExp(`[✂🎟]\\W*(?:coupon|codice|code|promo)?(?:\\s+(?:sconto|discount)\\b)?\\W{0,10}(${COUPON_RE.source})`, 'iu'));
  const couponCode = couponM ? couponM[1].toUpperCase() : '';

  // Rimuovi righe che contengono sconti extra/bonus (PayPal, cashback, rimborso…)
  // per evitare che importi come "-15,00€" vengano scambiati per il prezzo del prodotto
  const priceText = text.split('\n')
    .filter(line => !/paypal|cashback|rimborso|sconto\s+extra|sconto\s+aggiuntivo|bonus|credito/i.test(line))
    .filter(line => !/a\s+confezione|al?\s+pezzo|per\s+(?:confezione|pezzo|unit[àa]|snack|barr[ae]|biscotto|cialda|bustina|capsula|compressa|tablet|dose)|cadauno|l[''']uno|l[''']una|\bunit(?:à|a)\b/i.test(line))
    // Rimuovi righe dove il numero è l'importo dello sconto, non il prezzo finale
    // es. "Allenati a casa con 76€ di sconto" → 76 NON è il prezzo
    .filter(line => !/[\d.,]+\s*[€$]\s*di\s+(?:sconto|risparmio)\b/i.test(line))
    .filter(line => !/\bsconto\s+(?:di|del)\s*[\d.,]+\s*[€$]/i.test(line))
    .filter(line => !/\brisparmia(?:ndo)?\s+[\d.,]+\s*[€$]/i.test(line))
    // Varianti con "euro" a parole e importi di sconto/buono (es. "20 euro di sconto", "coupon da 20€")
    .filter(line => !/[\d.,]+\s*(?:€|\$|euro)\s*(?:di\s+)?(?:sconto|risparmio|coupon|buono|in\s+meno)\b/i.test(line))
    .filter(line => !/\b(?:sconto|coupon|buono|risparmi[ao]?)\s+(?:di|da|del)?\s*[\d.,]+\s*(?:€|\$|euro)/i.test(line))
    .join('\n');

  // Righe che dichiarano esplicitamente il prezzo ("💰 A soli 27,22€ anziché 40,00€", "Prezzo: 9,99€").
  // Se esistono e contengono prezzi, si usano SOLO quelle: così i commenti con importi
  // ("spedizione 5€", "risparmi 20€", "con 76€ di sconto") non vengono scambiati per il prezzo.
  const PRICE_LINE_RE = /\ba\s+sol[io]\b|\bsolo\s+a\b|anzich|invece\s+di|\bprezzo\b|\bora\s+a\b|\bscende\s+a\b|💰|💶|💵|💸|🏷/i;
  // "prezzo consigliato/di listino/medio…" indica il prezzo di riferimento, non quello finale:
  // quelle righe non sono prioritarie (restano comunque nel calcolo completo di fallback).
  const REF_PRICE_RE = /prezzo\s+(?:consigliato|di\s+listino|medio|pieno|precedente|originale|abituale)/i;
  const priorityText = priceText.split('\n').filter(line => PRICE_LINE_RE.test(line) && !REF_PRICE_RE.test(line)).join('\n');

  // Prezzi con € o $ sia dopo (12,99€ / 1.234,56€) sia prima (€12.99 / $1,234.56)
  // Gestisce separatore migliaia europeo (punto): 1.399,00€ → 1399.00
  // e separatore migliaia anglosassone (virgola): 1,399.00€ → 1399.00
  // (?<![\d-]) esclude: importi negativi "-15,00€" E match parziali nel mezzo di un numero
  // (es. "1100,00€" era parsato come "100,00€" con \d{1,3} che iniziava dal 2° carattere).
  // \d{1,4} gestisce prezzi a 4 cifre senza separatore migliaia (es. 1100,00€ / 2500,00€).
  const PRICE_EU_RE  = /(?<![\d-])(\d{1,4}(?:\.\d{3})*,\d{2})\s*[€$]/gu;  // 1.399,00€ / 1100,00€
  const PRICE_INT_RE = /(?<![\d-])(\d{1,4}(?:,\d{3})*\.\d{2})\s*[€$]/gu;  // 1,399.00€
  const PRICE_EU_PRE  = /[€$]\s*(\d{1,4}(?:\.\d{3})*,\d{2})/gu; // €1.399,00 / €1100,00
  const PRICE_INT_PRE = /[€$]\s*(\d{1,4}(?:,\d{3})*\.\d{2})/gu; // €1,399.00
  // Prezzi interi senza decimali: 15€ — lookbehind evita di catturare "99" da "34,99€"
  const PRICE_WHOLE_AF  = /(?<![-,.])\b(\d{1,4})\s*[€$]/gu;
  const PRICE_WHOLE_PRE = /[€$]\s*(\d{1,4})(?![,.\d])/gu;
  const parseEU  = (s: string) => parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0;
  const parseINT = (s: string) => parseFloat(s.replace(/,/g, '')) || 0;
  const pricesIn = (priceText: string): number[] => {
  const priceAfter  = [
    ...[...priceText.matchAll(PRICE_EU_RE)].map(m => parseEU(m[1])),
    ...[...priceText.matchAll(PRICE_INT_RE)].map(m => parseINT(m[1])),
    ...[...priceText.matchAll(PRICE_WHOLE_AF)].map(m => parseInt(m[1], 10)),
  ];
  const priceBefore = [
    ...[...priceText.matchAll(PRICE_EU_PRE)].map(m => parseEU(m[1])),
    ...[...priceText.matchAll(PRICE_INT_PRE)].map(m => parseINT(m[1])),
    ...[...priceText.matchAll(PRICE_WHOLE_PRE)].map(m => parseInt(m[1], 10)),
  ];
  return [...priceAfter, ...priceBefore].filter(p => p > 0.5 && p < 100000);
  };
  const priorityPrices = priorityText ? pricesIn(priorityText) : [];
  const prices = priorityPrices.length ? priorityPrices : pricesIn(priceText);

  const textPrice = prices.length ? Math.min(...prices) : 0;
  const maxPrice  = prices.length >= 2 ? Math.max(...prices) : 0;
  const textOriginalPrice = maxPrice > textPrice ? maxPrice : 0;

  // Flag emoji → country code (es. 🇨🇳 → "CN")
  const flagM = text.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  let textCountry = '';
  if (flagM) {
    const cp0 = (flagM[0].codePointAt(0) ?? 0x1F1E6) - 0x1F1E6;
    const cp1 = (flagM[0].codePointAt(2) ?? 0x1F1E6) - 0x1F1E6;
    textCountry = String.fromCharCode(65 + cp0, 65 + cp1);
  }

  return { couponCode, textPrice, textOriginalPrice, textCountry };
}

const activeClients = new Map<string, TelegramClient>();
const activePolls = new Map<string, ReturnType<typeof setTimeout>>();
const activeWatchdogs = new Map<string, ReturnType<typeof setInterval>>();
// Numero di avvio per utente: un startUser superato da uno più recente (es. reload arrivato
// mentre era ancora in connessione) si ritira e chiude il proprio client, invece di
// lasciare due client attivi per lo stesso account.
const startGeneration = new Map<string, number>();

// ── Avvio, chiusura e riconnessione dei client con tempi massimi (04/12, dopo il blocco del Monitor di 447338714) ──
// Ogni attesa verso Telegram o verso il database durante avvio, chiusura, polling e watchdog ha un tempo massimo: un'operazione
// che non termina non può più fermare il Monitor di un account. Un client scaduto viene SIGILLATO (niente riconnessione
// automatica, niente nuovi tentativi di connessione) e la sua generazione superata: non può più diventare attivo.
// Valori (sovrascrivibili solo per i test con le variabili MONITOR_T_*):
//  · connessione 90 s: GramJS prova la connessione fino a 10 volte con 2 s di pausa e poi attende la configurazione iniziale;
//    una connessione sana termina in 1–3 s, 90 s lasciano margine a 1–2 tentativi lenti;
//  · elenco chat 60 s (fino a 100 dialoghi, possibile attesa di flood ≤ 60 s già accettata dal client);
//  · singola richiesta 30 s (risoluzione di un canale, lettura messaggi, ping, query del database: di norma < 2 s);
//  · chiusura 30 s; avvio completo 10 min (rete di sicurezza: 8 canali × 3 tentativi con le pause esistenti).
const msDa = (nome: string, pred: number) => { const v = Number(process.env[nome]); return Number.isFinite(v) && v > 0 ? v : pred; };
const T_CONNESSIONE = msDa('MONITOR_T_CONNESSIONE', 90_000);
const T_DIALOGHI = msDa('MONITOR_T_DIALOGHI', 60_000);
const T_RICHIESTA = msDa('MONITOR_T_RICHIESTA', 30_000);
const T_CHIUSURA = msDa('MONITOR_T_CHIUSURA', 30_000);
const T_AVVIO = msDa('MONITOR_T_AVVIO', 10 * 60_000);
// Nuovi tentativi dopo un avvio non riuscito: 1, 2, 5, 10 min, poi ogni 15 min (al massimo 4 all'ora a regime, mai in parallelo).
const RIPROVE_AVVIO = (process.env.MONITOR_RIPROVE_AVVIO ?? '60000,120000,300000,600000,900000').split(',').map(Number).filter(n => n > 0);
const PAGINE_ARRETRATI = 10;   // recupero arretrati: fino a 10 pagine da 50 messaggi per canale e per giro di polling

class Scaduto extends Error { constructor(cosa: string, msMax: number) { super(`${cosa}: nessuna risposta entro ${Math.round(msMax / 1000)} s`); this.name = 'Scaduto'; } }
function entro<T>(p: PromiseLike<T>, msMax: number, cosa: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const pr = Promise.resolve(p); pr.catch(() => {});   // l'esito tardivo di un'operazione scaduta non genera rifiuti non gestiti
  return Promise.race([pr, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Scaduto(cosa, msMax)), msMax); })]).finally(() => clearTimeout(t));
}

type FabbricaClient = (sessione: string, apiId: number, apiHash: string) => TelegramClient;
const fabbricaReale: FabbricaClient = (sessione, apiId, apiHash) => new TelegramClient(new StringSession(sessione), apiId, apiHash, {
  connectionRetries: 10,
  retryDelay: 2000,
  autoReconnect: true,
  useWSS: false,
  requestRetries: 5,
  floodSleepThreshold: 60,
});
let fabbricaClient: FabbricaClient = fabbricaReale;

// Client in fase di avvio (non ancora attivi): visibili alla chiusura e alla supervisione, così un avvio bloccato viene chiuso.
const clientInAvvio = new Map<string, { client: TelegramClient; inizio: number }>();
// Account che devono avere un client attivo (avvio riuscito almeno una volta) e nuovi tentativi programmati.
const utentiGestiti = new Set<string>();
const monitorNecessario = new Map<string, boolean>();
const riprovaAvvio = new Map<string, { timer: ReturnType<typeof setTimeout>; n: number }>();
// Una sola sequenza chiusura → avvio per account: niente avvii o riconnessioni sovrapposti per lo stesso account.
const sequenze = new Map<string, Promise<void>>();
function inSequenza(userId: string, fn: () => Promise<void>): Promise<void> {
  const prec = sequenze.get(userId) ?? Promise.resolve();
  const p: Promise<void> = prec.catch(() => {}).then(fn).catch(e => console.error(`[tg-monitor] errore reload ${userId}:`, e))
    .finally(() => { if (sequenze.get(userId) === p) sequenze.delete(userId); });
  sequenze.set(userId, p);
  return p;
}

// Sigillo di un client chiuso o scaduto (GramJS 2.26.22): niente più riconnessioni automatiche né nuovi tentativi di connessione,
// ciclo degli aggiornamenti fermo (_destroyed). Necessario perché un connect() ancora in corso può aprire un socket dopo destroy().
function sigilla(client: any) {
  try {
    client._destroyed = true;
    const snd = client._sender;
    if (snd) { snd._autoReconnect = false; snd._retries = 0; snd._reconnectRetries = 0; snd.userDisconnected = true; }
  } catch { /* client simulato o versione diversa: nessun effetto */ }
}
async function chiudiClient(userId: string, client: any): Promise<void> {
  sigilla(client);
  try {
    // destroy() e non disconnect(): in GramJS 2.26 disconnect() lascia attivo il ciclo interno degli aggiornamenti
    // (_updateLoop gira finché _destroyed è false). destroy() ferma il ciclo, chiude i mittenti e rimuove i gestori;
    // non fa logout, quindi la sessione salvata resta valida.
    if (typeof client.destroy === 'function') await entro(client.destroy(), T_CHIUSURA, 'chiusura del client');
    else await entro(client.disconnect(), T_CHIUSURA, 'chiusura del client');
  } catch (e: any) {
    console.warn(`[tg-monitor] ${userId} — chiusura client non completata (${e?.message ?? e}): client sigillato, provo disconnect()`);
    try { await entro(client.disconnect(), T_CHIUSURA, 'disconnessione'); } catch { /* ignora */ }
  }
  // Seconda chiusura ritardata: copre un tentativo di connessione già partito nell'istante della chiusura.
  const t = setTimeout(() => { sigilla(client); try { const r = client._sender?.disconnect?.(); if (r?.catch) r.catch(() => {}); } catch { /* ignora */ } }, T_CHIUSURA);
  (t as any).unref?.();
}

// Fascia fissa 06:00-01:00 ora italiana: usata SOLO per la riconnessione proattiva di sicurezza (invariata). Ora 0 corretta con lib/fasce
// (prima il formato en-US dava "24", che per coincidenza produceva lo stesso risultato).
function isActiveHours(): boolean {
  const h = Math.floor(minutiRoma() / 60);
  return h < 1 || h >= 6;
}

// Ritmo del polling di riserva PER ACCOUNT (un solo ciclo per account; la ricezione push resta sempre attiva):
//  · 30 s se almeno una destinazione delle sue sorgenti è nella propria fascia di pubblicazione con AutoPost attivo,
//    oppure se almeno una sorgente ha «Pubblica subito» con AutoPost attivo (pubblicazione 24/24);
//  · 5 min negli altri casi. Impostazioni lette al massimo una volta al minuto; errore di lettura → fascia fissa precedente.
const ritmoCache = new Map<string, { scade: number; ms: number }>();
async function ritmoPolling(userId: string, sorgenti: Array<{ autoPublish: boolean; destChannel: string | null }>): Promise<number> {
  const c = ritmoCache.get(userId);
  if (c && c.scade > Date.now()) return c.ms;
  let attivo = isActiveHours();
  try {
    const righe = await sql<{ user_id: string; data: unknown }[]>`SELECT user_id, data FROM settings WHERE user_id = ${userId} OR user_id LIKE ${userId + ':%'}`;
    const cfgDi = new Map(righe.map(r => [String(r.user_id), (typeof r.data === 'string' ? JSON.parse(r.data) : r.data ?? {}) as Record<string, any>]));
    // Stesse regole del ciclo di pubblicazione: conta solo un profilo con la propria riga di impostazioni, il PROPRIO «attivo» e la
    // PROPRIA fascia (predefinita 08:00–22:00), nessuna eredità dal principale; utente bloccato dall'Admin → nessuna pubblicazione.
    const bloccato = !!cfgDi.get(userId)?.blocked;
    const ora = minutiRoma();
    attivo = !bloccato && sorgenti.some(s => {
      const cfg = cfgDi.get(s.destChannel ? `${userId}:${s.destChannel}` : userId);
      if (!cfg?.attivo) return false;
      return s.autoPublish || inFascia(ora, cfg.oraI ?? '08:00', cfg.oraF ?? '22:00');
    });
  } catch { /* database non raggiungibile: fascia fissa precedente */ }
  const ms = attivo ? 30_000 : 5 * 60_000;
  ritmoCache.set(userId, { scade: Date.now() + 60_000, ms });
  if (ritmoCache.size > 100) ritmoCache.delete(ritmoCache.keys().next().value as string);
  return ms;
}

// Dedup in-memory: chiave "productId:destChannel" → canali diversi possono pubblicare lo stesso prodotto.
// check+add sincroni → atomici nel single-thread Node.js.
const recentlyProcessedProducts = new Map<string, Set<string>>();

// Dedup URL-level: blocca la stessa URL prima ancora del fetch prodotto (gestisce repost/forward identici).
const recentlyProcessedUrls = new Map<string, Set<string>>();

// Dedup prodotti: controlla sul DB se gli stessi productId sono già stati pubblicati/accodati
// per lo stesso canale di destinazione nelle ultime 24h (PM2-restart safe).
async function wasRecentlyQueuedDB(userId: string, productIds: string[], destChannel: string | null = null): Promise<boolean> {
  if (!productIds.length) return false;
  const normalizeId = (s: string) => s.trim().toUpperCase();
  const targetIds = productIds.map(normalizeId).filter(Boolean);
  if (!targetIds.length) return false;
  try {
    // 1) Controlla draft in coda — blocca solo se stesso canale (o entrambi senza canale)
    const drafts = await sql<{ posts: unknown; created_at: string; dest_channel: string | null }[]>`
      SELECT posts, created_at, dest_channel FROM autopost_queue
      WHERE user_id = ${userId} AND status = 'draft'
    `;
    for (const row of drafts) {
      const posts: any[] = typeof row.posts === 'string' ? JSON.parse(row.posts) : (row.posts as any[]) ?? [];
      const ids = posts.map((p: any) => normalizeId(String(p.productId ?? p.asin ?? ''))).filter(Boolean);
      const hit = targetIds.find(id => ids.includes(id));
      if (hit) {
        // "stesso canale" = non sappiamo il target (conservativo) OPPURE canale esatto.
        // NON includiamo "row.dest_channel === null": un draft senza canale va al default,
        // non deve bloccare richieste con canale specifico (evita falsi positivi multi-canale).
        const sameChannel = destChannel === null || row.dest_channel === destChannel;
        if (sameChannel) {
          console.log(`[tg-monitor] dedup DB draft: bloccato ${hit} draft_ch=${row.dest_channel ?? 'null'} target_ch=${destChannel ?? 'null'} (${row.created_at})`);
          return true;
        }
        console.log(`[tg-monitor] dedup DB draft: trovato ${hit} ma canale diverso draft_ch=${row.dest_channel ?? 'null'} target_ch=${destChannel ?? 'null'} → no block`);
      }
    }
    // 2) Controlla autopost_queue pubblicati di recente (status='published', ultime 24h).
    // dest_channel in autopost_queue è lo stesso valore passato qui (es. @username o ID numerico),
    // quindi il confronto funziona anche per canali con @username (a differenza di published_posts
    // dove chat_id è sempre l'ID numerico e non coincide con @username).
    const recentPublished = await sql<{ id: string; posts: unknown; created_at: string; dest_channel: string | null }[]>`
      SELECT id, posts, created_at, dest_channel FROM autopost_queue
      WHERE user_id = ${userId}
        AND status = 'published'
        AND created_at > NOW() - INTERVAL '24 hours'
    `;
    for (const row of recentPublished) {
      const posts2: any[] = typeof (row as any).posts === 'string' ? JSON.parse((row as any).posts) : ((row as any).posts as any[]) ?? [];
      const ids2 = posts2.map((p: any) => normalizeId(String(p.productId ?? p.asin ?? ''))).filter(Boolean);
      const hit2 = targetIds.find(id => ids2.includes(id));
      if (hit2) {
        const sameChannel2 = destChannel === null || row.dest_channel === destChannel || row.dest_channel === null;
        if (sameChannel2) {
          console.log(`[tg-monitor] dedup DB published queue: bloccato ${hit2} ch=${row.dest_channel ?? 'null'} (${row.created_at})`);
          return true;
        }
      }
    }
    // 3) Controlla già pubblicati nelle ultime 24h in published_posts — funziona se chat_id è numerico.
    // Se destChannel è null = non sappiamo il canale → blocca su tutto (comportamento conservativo).
    // Se destChannel è @username → la query non filtra per canale (chat_id è numerico, non coincide).
    const isNumericChannel = destChannel ? /^-?\d+$/.test(destChannel) : false;
    const channelFilter = (destChannel && isNumericChannel)
      ? sql`AND chat_id = ${destChannel}`
      : sql``;
    const published = await sql<{ product_id: string; published_at: string }[]>`
      SELECT product_id, published_at FROM published_posts
      WHERE user_id = ${userId}
        AND published_at > NOW() - INTERVAL '24 hours'
        AND product_id = ANY(${targetIds})
        ${channelFilter}
      LIMIT 1
    `;
    if (published.length) {
      console.log(`[tg-monitor] dedup DB: trovato ${published[0].product_id} in published_posts (${published[0].published_at})`);
      return true;
    }
  } catch (e: any) { console.warn('[tg-monitor] wasRecentlyQueuedDB errore:', e.message); }
  return false;
}

let serverPort = 3000;

export function initTgMonitor(port: number) {
  serverPort = port;
  // Crea tabella per persistere lastMsgId tra riavvii
  sql`CREATE TABLE IF NOT EXISTS tg_monitor_state (
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    last_msg_id BIGINT DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    PRIMARY KEY (user_id, channel)
  )`.catch(() => {});
  startAll().catch(e => console.error('[tg-monitor] errore avvio:', e));

  // Watchdog: ogni 5 minuti controlla se i client sono ancora connessi
  setInterval(supervisiona, 60 * 1000);

  // Price-check: ogni 30 minuti chiama publish che controlla le offerte scadute su tutti i post
  setInterval(async () => {
    try {
      const headers = internalHeaders(null, true);
      await fetch(`http://localhost:${serverPort}/api/autopost/publish`, { method: 'POST', headers, body: '{}', redirect: 'error' });
      console.log('[tg-monitor] price-check (publish) completato');
    } catch (e: any) {
      console.warn('[tg-monitor] price-check errore:', e.message);
    }
  }, 30 * 60 * 1000);
}

// Supervisione ogni minuto (prima ogni 5 min e solo sui client attivi). Controlla lo STATO dei client, non il flusso dei messaggi:
// l'assenza di messaggi dalle sorgenti non è un guasto.
//  · client attivo disconnesso → riavvio (come prima);
//  · avvio in corso oltre il tempo massimo → riavvio (rete di sicurezza: di norma lo chiude già avvia());
//  · account da monitorare senza client attivo, senza avvio in corso e senza nuovo tentativo programmato → riavvio.
let ultimoControlloDisconnessi = 0;
function supervisiona() {
  const ora = Date.now();
  if (ora - ultimoControlloDisconnessi >= 5 * 60 * 1000) {
    ultimoControlloDisconnessi = ora;
    for (const [userId, client] of activeClients) {
      if (!client.connected) {
        console.log(`[tg-monitor] ${userId} — client disconnesso, riavvio...`);
        reloadUser(userId);
      }
    }
  }
  for (const [userId, a] of clientInAvvio) {
    if (ora - a.inizio > T_AVVIO + 60_000) {
      console.warn(`[tg-monitor] ${userId} — avvio in corso da ${Math.round((ora - a.inizio) / 1000)} s: chiudo e riavvio`);
      startGeneration.set(userId, (startGeneration.get(userId) ?? 0) + 1);
      clientInAvvio.delete(userId);
      chiudiClient(userId, a.client).catch(() => {});
      reloadUser(userId);
    }
  }
  for (const userId of utentiGestiti) {
    if (monitorNecessario.get(userId) === false) continue;
    if (activeClients.has(userId) || clientInAvvio.has(userId) || sequenze.has(userId) || riprovaAvvio.has(userId) || reloadDebounceTimers.has(userId)) continue;
    console.warn(`[tg-monitor] ${userId} — nessun client attivo né avvio in corso: riavvio`);
    reloadUser(userId);
  }
}

// Debounce: più chiamate ravvicinate (es. swap di due canali) producono un solo reload
const reloadDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function getActiveClient(baseUserId: string) {
  return activeClients.get(baseUserId);
}

export function reloadUser(userId: string) {
  const isDevInstance = serverPort === 3001;
  const isDevUser = userId.endsWith('_dev');
  if (isDevInstance !== isDevUser) {
    console.log(`[tg-monitor] reloadUser ${userId} ignorato: non appartiene a questa istanza (${isDevInstance ? 'dev' : 'stable'})`);
    return;
  }
  // Cancella un reload già pendente per questo utente
  const existing = reloadDebounceTimers.get(userId);
  if (existing) clearTimeout(existing);
  // Aspetta 300ms: se arrivano più PATCH ravvicinate (swap canali) parte un solo reload
  const t = setTimeout(() => {
    reloadDebounceTimers.delete(userId);
    inSequenza(userId, async () => { await stopUser(userId); await avvia(userId); });
  }, 300);
  reloadDebounceTimers.set(userId, t);
}

async function startAll() {
  const sessions = await sql<{ user_id: string }[]>`
    SELECT user_id FROM tg_sessions WHERE status = 'active'
  `;
  // Ogni istanza gestisce solo i propri utenti:
  // - dev (porta 3001): user_id che finisce con _dev
  // - stable (porta 3000): tutti gli altri
  // Questo evita che entrambe le istanze monitorino lo stesso canale → doppioni.
  const isDevInstance = serverPort === 3001;
  const myUsers = sessions.filter(s =>
    isDevInstance ? s.user_id.endsWith('_dev') : !s.user_id.endsWith('_dev')
  );
  console.log(`[tg-monitor] istanza ${isDevInstance ? 'dev' : 'stable'} (porta ${serverPort}) — utenti: ${myUsers.map(s => s.user_id).join(', ') || 'nessuno'}`);
  // Avvii in parallelo, ciascuno nella propria sequenza e con tempi massimi: un account bloccato non ritarda gli altri.
  await Promise.all(myUsers.map(({ user_id }) => inSequenza(user_id, () => avvia(user_id))));
  await riprendiSospesi(myUsers.map(s => s.user_id)).catch(e => console.warn('[tg-monitor] ripresa lavori sospesi:', e?.message ?? e));
}

async function stopUser(userId: string) {
  // Qualsiasi avvio ancora in corso per questo utente è da considerare superato
  startGeneration.set(userId, (startGeneration.get(userId) ?? 0) + 1);
  // Rimuovi subito da maps (sincrono) prima di qualsiasi async,
  // così startUser non trova valori stale se parte in parallelo
  const poll = activePolls.get(userId);
  if (poll) { clearTimeout(poll); activePolls.delete(userId); }
  const watchdog = activeWatchdogs.get(userId);
  if (watchdog) { clearInterval(watchdog); activeWatchdogs.delete(userId); }
  const existing = activeClients.get(userId);
  const inAvvio = clientInAvvio.get(userId);
  if (inAvvio) clientInAvvio.delete(userId);
  if (existing) {
    activeClients.delete(userId);
    // destroy() (non disconnect()): con le riconnessioni proattive ogni 45 min un client non distrutto restava in memoria
    // con il suo ciclo di aggiornamenti (~75 client al giorno). chiudiClient aggiunge il tempo massimo e il sigillo.
    await chiudiClient(userId, existing);
  }
  if (inAvvio && inAvvio.client !== existing) await chiudiClient(userId, inAvvio.client);
}

// Avvio supervisionato: tempo massimo complessivo, chiusura del client in caso di blocco o errore e nuovi tentativi limitati.
async function avvia(userId: string): Promise<void> {
  const prec = riprovaAvvio.get(userId);
  if (prec) clearTimeout(prec.timer);
  try {
    const esito = await entro(startUser(userId), T_AVVIO, 'avvio del client');
    if (esito === 'attivo') { utentiGestiti.add(userId); monitorNecessario.set(userId, true); riprovaAvvio.delete(userId); }
    else if (esito === 'non-necessario') { monitorNecessario.set(userId, false); riprovaAvvio.delete(userId); }
    // 'superato': un'altra sequenza ha già preso il suo posto
  } catch (e: any) {
    // L'avvio scaduto o fallito non può più completarsi: generazione superata e client chiuso e sigillato.
    startGeneration.set(userId, (startGeneration.get(userId) ?? 0) + 1);
    const c = clientInAvvio.get(userId);
    if (c) { clientInAvvio.delete(userId); await chiudiClient(userId, c.client); }
    const n = prec?.n ?? 0;
    const attesa = RIPROVE_AVVIO[Math.min(n, RIPROVE_AVVIO.length - 1)] ?? 900_000;
    console.warn(`[tg-monitor] ${userId} — avvio non riuscito (${e?.message ?? e}): client chiuso, nuovo tentativo ${n + 1} tra ${Math.round(attesa / 1000)} s`);
    utentiGestiti.add(userId); monitorNecessario.set(userId, true);
    const timer = setTimeout(() => reloadUser(userId), attesa);
    (timer as any).unref?.();
    riprovaAvvio.set(userId, { timer, n: n + 1 });
  }
}

async function startUser(userId: string): Promise<'attivo' | 'non-necessario' | 'superato'> {
  const [session] = await entro(sql<{ session_string: string }[]>`
    SELECT session_string FROM tg_sessions WHERE user_id = ${userId} AND status = 'active'
  `, T_RICHIESTA, 'lettura della sessione');
  if (!session) return 'non-necessario';
  const myGeneration = (startGeneration.get(userId) ?? 0) + 1;
  startGeneration.set(userId, myGeneration);
  const superseded = () => startGeneration.get(userId) !== myGeneration;

  const channelRows = await entro(sql<{ channel: string; auto_publish: boolean; dest_channel: string | null; force_errore: boolean; platform_filter: string }[]>`
    SELECT mc.channel, COALESCE(mc.auto_publish, false) AS auto_publish,
      CASE
        WHEN mc.user_id = ${userId} THEN mc.dest_channel
        ELSE split_part(mc.user_id, ':', 2)
      END AS dest_channel,
      COALESCE(mc.force_errore, false) AS force_errore,
      COALESCE(mc.platform_filter, 'all') AS platform_filter
    FROM tg_monitor_channels mc
    WHERE (mc.user_id = ${userId} OR mc.user_id LIKE ${userId + ':%'})
      AND mc.active = true
  `, T_RICHIESTA, 'lettura dei canali');
  if (!channelRows.length) return 'non-necessario';

  const apiId = parseInt(process.env.TG_API_ID || '0', 10);
  const apiHash = process.env.TG_API_HASH || '';
  if (!apiId || !apiHash) {
    console.warn('[tg-monitor] TG_API_ID/TG_API_HASH non configurati');
    return 'non-necessario';
  }
  if (superseded()) return 'superato';

  const client = fabbricaClient(session.session_string, apiId, apiHash);
  clientInAvvio.set(userId, { client, inizio: Date.now() });
  const fineAvvio = () => { if (clientInAvvio.get(userId)?.client === client) clientInAvvio.delete(userId); };
  const ritirati = async (quando: string) => {
    console.log(`[tg-monitor] ${userId} — avvio superato ${quando}, chiudo questo client`);
    fineAvvio();
    if (activeClients.get(userId) === client) activeClients.delete(userId);
    await chiudiClient(userId, client);
    return 'superato' as const;
  };

  await entro(client.connect(), T_CONNESSIONE, 'connessione a Telegram');
  if (superseded()) return ritirati('durante la connessione');
  // Breve pausa per stabilizzare la connessione prima di chiamare getEntity
  await new Promise(r => setTimeout(r, 3000));
  // Carica i dialoghi per inizializzare il pts di ogni canale — senza questo
  // GramJS non riceve aggiornamenti dai canali non ancora "visti" dalla sessione
  await entro(client.getDialogs({ limit: 100 }), T_DIALOGHI, 'elenco delle chat')
    .catch((e: any) => { if (e instanceof Scaduto) console.warn(`[tg-monitor] ${userId} — ${e.message} (non bloccante)`); });
  if (superseded()) return ritirati('da uno più recente');
  fineAvvio();
  activeClients.set(userId, client);

  // Normalizza un ID canale Telegram nelle sue forme canoniche
  // es. "-1003798740494" → core="3798740494", aggiunge anche "-1003798740494"
  function addChannelIds(id: string | bigint) {
    const s = String(id).replace(/^-/, '');
    const core = s.startsWith('100') && s.length >= 12 ? s.slice(3) : s;
    monitoredIds.add(core);
    monitoredIds.add(`-100${core}`);
    monitoredIds.add(s); // forma con eventuale prefisso 100
  }

  // Risolve ogni canale nel suo ID numerico
  const monitoredIds = new Set<string>();
  const unresolvedChannels: string[] = []; // canali username non risolti all'avvio
  const channelEntities: Array<{ entity: any; core: string; lastMsgId: number; autoPublish: boolean; destChannel: string | null; forceErrore: boolean; platformFilter: string }> = [];
  // Mappa canale → lista destinazioni (gestisce lo stesso sorgente su più profili/canali dest)
  const channelDestsMap = new Map<string, Array<{ auto_publish: boolean; dest_channel: string | null; force_errore: boolean; platform_filter: string }>>();
  for (const { channel, auto_publish, dest_channel, force_errore, platform_filter } of channelRows) {
    const arr = channelDestsMap.get(channel) ?? [];
    arr.push({ auto_publish, dest_channel: dest_channel ?? null, force_errore: force_errore ?? false, platform_filter: platform_filter ?? 'all' });
    channelDestsMap.set(channel, arr);
  }
  // Mappa core numerico → destinations per fallback quando la risoluzione entità fallisce
  const coreDestsMap = new Map<string, Array<{ auto_publish: boolean; dest_channel: string | null; force_errore: boolean; platform_filter: string }>>();
  const processedMsgIds = new Set<string>(); // dedup push+polling (chiave: core:msgId:destChannel)

  console.log(`[tg-monitor] ${userId} — canali da risolvere: ${[...channelDestsMap.keys()].join(', ')}`);

  // Risolvi ogni canale sorgente unico una sola volta, poi aggiungi un'entry per ogni destinazione
  for (const [channel, dests] of channelDestsMap) {
    const isNumeric = /^-?\d+$/.test(channel);
    if (isNumeric) {
      addChannelIds(channel); // fallback immediato per ID numerici
      const s = channel.replace(/^-/, '');
      const rawCore = s.startsWith('100') && s.length >= 12 ? s.slice(3) : s;
      coreDestsMap.set(rawCore, dests);
    }

    let resolved = false;
    for (let attempt = 1; attempt <= 3 && !resolved; attempt++) {
      try {
        if (attempt > 1) await new Promise(r => setTimeout(r, 4000 * attempt));
        if (superseded()) break;
        const entityRef: any = isNumeric ? BigInt(channel) : channel;
        const entity = await entro(client.getEntity(entityRef), T_RICHIESTA, `risoluzione di "${channel}"`) as any;
        addChannelIds(entity.id);
        // Forza l'inizializzazione dello stato MTProto per questo canale specifico —
        // senza questo Telegram non invia aggiornamenti ai canali "non visti" dalla sessione
        await entro((async () => client.invoke(new Api.messages.GetPeerDialogs({
          peers: [new Api.InputDialogPeer({ peer: await client.getInputEntity(entity) })],
        })))(), T_RICHIESTA, 'stato del canale').catch(() => {});
        // Registra entità per polling di fallback e inizializza lastMsgId
        const initMsgs = await entro(client.getMessages(entity, { limit: 1 }), T_RICHIESTA, 'ultimo messaggio').catch(() => [] as any[]);
        const entityCore = (() => { const s = String(entity.id).replace(/^-/, ''); return s.startsWith('100') && s.length >= 12 ? s.slice(3) : s; })();
        const currentLastId = (initMsgs as any[])[0]?.id ?? 0;
        // Legge lastMsgId persistito nel DB per non perdere messaggi tra riavvii
        const [storedState] = await entro(sql<{ last_msg_id: number }[]>`
          SELECT last_msg_id FROM tg_monitor_state WHERE user_id = ${userId} AND channel = ${entityCore}
        `, T_RICHIESTA, 'posizione salvata').catch(() => [] as any[]);
        const initLastId = storedState?.last_msg_id
          ? Math.min(storedState.last_msg_id, currentLastId) // mai andare oltre l'attuale (sicurezza)
          : currentLastId;
        // Un'entry per ogni profilo/destinazione che monitora questo canale sorgente
        for (const { auto_publish: ap, dest_channel: dc, force_errore: fe, platform_filter: pf } of dests) {
          channelEntities.push({ entity, core: entityCore, lastMsgId: initLastId, autoPublish: ap, destChannel: dc, forceErrore: fe ?? false, platformFilter: pf ?? 'all' });
          console.log(`[tg-monitor] ${userId} — canale "${channel}" → id ${entity.id} lastMsgId=${initLastId}${storedState ? '(db)' : '(live)'} autoPublish=${ap} destChannel=${dc ?? 'default'} forceErrore=${fe ?? false} platformFilter=${pf ?? 'all'} (tentativo ${attempt})`);
        }
        coreDestsMap.set(entityCore, dests); // aggiorna con il core corretto
        resolved = true;
      } catch (e: any) {
        console.warn(`[tg-monitor] ${userId} — tentativo ${attempt}/3 fallito per "${channel}": ${e.message}`);
      }
    }
    if (!resolved && !isNumeric) unresolvedChannels.push(channel);
  }

  console.log(`[tg-monitor] ${userId} — monitoredIds dopo risoluzione: [${[...monitoredIds].join(', ')}]`);

  if (superseded()) return ritirati('durante la risoluzione dei canali');

  if (!monitoredIds.size) {
    console.warn(`[tg-monitor] ${userId} — nessun canale risolvibile, monitoring non avviato`);
    return 'non-necessario';
  }

  // Ascolta TUTTI i messaggi, filtra manualmente per ID canale
  client.addEventHandler(async (event: any) => {
    try {
      // Solo il client attivo dell'account elabora: un client sostituito (anche se la sua
      // chiusura fosse fallita) resta inerte e non può creare elaborazioni doppie.
      if (activeClients.get(userId) !== client) return;
      const msg = event.message;
      if (!msg) return;

      const rawId = String(msg.chatId ?? msg.peerId?.channelId ?? '');
      if (!rawId || rawId === '0') return;

      // Normalizza per il matching: estrae il core ID
      const pos = rawId.replace(/^-/, '');
      const core = pos.startsWith('100') && pos.length >= 12 ? pos.slice(3) : pos;
      let isMonitored = monitoredIds.has(rawId) || monitoredIds.has(core) || monitoredIds.has(`-100${core}`);

      // Lazy resolution: se non è monitorato e ci sono canali username non risolti all'avvio,
      // prova a risolverli ora e controlla se corrispondono al chatId ricevuto
      if (!isMonitored && unresolvedChannels.length > 0) {
        for (let i = unresolvedChannels.length - 1; i >= 0; i--) {
          const ch = unresolvedChannels[i];
          try {
            const entity = await entro(client.getEntity(ch), T_RICHIESTA, `risoluzione di "${ch}"`) as any;
            addChannelIds(entity.id);
            // Popola channelEntities e coreDestsMap così auto_publish funziona correttamente
            const lazyCore = (() => { const s = String(entity.id).replace(/^-/, ''); return s.startsWith('100') && s.length >= 12 ? s.slice(3) : s; })();
            const lazyDests = channelDestsMap.get(ch) ?? [{ auto_publish: false, dest_channel: null, force_errore: false, platform_filter: 'all' }];
            const lazyMsgs = await entro(client.getMessages(entity, { limit: 1 }), T_RICHIESTA, 'ultimo messaggio').catch(() => [] as any[]);
            const lazyLastId = (lazyMsgs as any[])[0]?.id ?? 0;
            for (const { auto_publish: ap, dest_channel: dc, force_errore: fe, platform_filter: pf } of lazyDests) {
              channelEntities.push({ entity, core: lazyCore, lastMsgId: lazyLastId, autoPublish: ap, destChannel: dc, forceErrore: fe ?? false, platformFilter: pf ?? 'all' });
            }
            coreDestsMap.set(lazyCore, lazyDests);
            console.log(`[tg-monitor] ${userId} — risolto lazily "${ch}" → ${entity.id} autoPublish=${lazyDests[0].auto_publish}`);
            unresolvedChannels.splice(i, 1); // rimosso dalla lista pending
          } catch { /* ignora */ }
        }
        isMonitored = monitoredIds.has(rawId) || monitoredIds.has(core) || monitoredIds.has(`-100${core}`);
      }

      console.log(`[tg-monitor] ${userId} — msg chatId=${rawId} monitored=${isMonitored}`);
      if (!isMonitored) return;

      // Dedup con polling — usa stesso formato chiave del poll (core:msgId:destChannel)
      const matchingForDedup = channelEntities.filter(c => c.core === core);
      const baseKey = `${core}:${msg.id ?? ''}`;
      // Controlla se TUTTI i profili hanno già processato questo messaggio
      const allAlreadyProcessed = matchingForDedup.length > 0
        ? matchingForDedup.every(ce => processedMsgIds.has(`${baseKey}:${ce.destChannel ?? ''}`))
        : processedMsgIds.has(baseKey);
      if (allAlreadyProcessed) return;
      // Marca come processati per tutti i profili + aggiorna lastMsgId
      for (const ce of matchingForDedup) processedMsgIds.add(`${baseKey}:${ce.destChannel ?? ''}`);
      if (!matchingForDedup.length) processedMsgIds.add(baseKey);
      for (const ce of matchingForDedup) { if ((msg.id ?? 0) > ce.lastMsgId) ce.lastMsgId = msg.id; }

      const text: string = msg.message ?? '';
      console.log(`[tg-monitor] ${userId} — messaggio da ${rawId}: "${text.slice(0, 80)}"`);

      // Raccoglie URL sia dal testo che dalle entities (link con testo personalizzato)
      const urlSet = new Set<string>();

      // URL nel testo plain
      const textUrls = text.match(PRODUCT_URL_RE) ?? [];
      textUrls.forEach(u => urlSet.add(u));

      // URL nelle entities Telegram (MessageEntityTextUrl / MessageEntityUrl)
      const entities: any[] = msg.entities ?? [];
      for (const entity of entities) {
        const entityUrl: string = entity.url ?? entity.href ?? '';
        if (entityUrl) urlSet.add(entityUrl);
      }

      // URL nei bottoni inline (replyMarkup) — comune nei post AliExpress dei canali
      const markup = msg.replyMarkup ?? msg.reply_markup;
      const markupRows: any[] = markup?.rows ?? markup?.inline_keyboard ?? [];
      for (const row of markupRows) {
        const buttons: any[] = row.buttons ?? row ?? [];
        for (const btn of buttons) {
          const btnUrl: string = btn.url ?? '';
          if (btnUrl) urlSet.add(btnUrl);
        }
      }

      // Filtra solo URL Amazon/AliExpress — reset lastIndex prima di ogni test()
      // perché la regex ha flag /g e lastIndex persiste tra chiamate .test() consecutive
      const urls = [...urlSet].filter(u => { PRODUCT_URL_RE.lastIndex = 0; return PRODUCT_URL_RE.test(u); });

      if (!urls.length) {
        console.log(`[tg-monitor] ${userId} — nessun link prodotto trovato (entities: ${entities.length} markup rows: ${markupRows.length})`);
        return;
      }
      console.log(`[tg-monitor] ${userId} — trovati ${urls.length} link: ${urls.join(', ').slice(0, 120)}`);

      // Deduplica URL
      const uniqueUrls: string[] = [];
      const seen = new Set<string>();
      for (const url of urls) {
        const clean = url.replace(/[.,;!?)]+$/, '');
        if (!seen.has(clean)) { seen.add(clean); uniqueUrls.push(clean); }
      }

      // 1 link → post singolo, 2+ link → post multiplo
      // Chiama processMessage per ogni profilo/destinazione che monitora questo canale sorgente
      const matchingEntities = channelEntities.filter(c => c.core === core);
      if (matchingEntities.length > 0) {
        for (const ce of matchingEntities) {
          processMessage(userId, uniqueUrls, ce.autoPublish, injectEntityUrls(text, entities), ce.destChannel, ce.forceErrore, ce.platformFilter).catch(e => console.error('[tg-monitor] errore processMessage:', e));
        }
      } else {
        // Fallback a coreDestsMap se l'entità non era risolvibile all'avvio
        const fallbackDests = coreDestsMap.get(core) ?? [{ auto_publish: false, dest_channel: null, force_errore: false, platform_filter: 'all' }];
        for (const { auto_publish: ap, dest_channel: dc, force_errore: fe, platform_filter: pf } of fallbackDests) {
          processMessage(userId, uniqueUrls, ap, injectEntityUrls(text, entities), dc, fe ?? false, pf ?? 'all').catch(e => console.error('[tg-monitor] errore processMessage:', e));
        }
      }
    } catch (e) {
      console.error('[tg-monitor] errore handler:', e);
    }
  }, new NewMessage({}));

  // Polling di fallback: ritmo dinamico per account secondo le fasce dei profili di destinazione (ritmoPolling).
  const runPoll = async () => {
    if (activeClients.get(userId) !== client) return; // client sostituito: il suo polling si ferma
    try {
    for (const info of channelEntities) {
      if (activeClients.get(userId) !== client) return; // sostituito durante il giro: nessuna richiesta sul client chiuso
      try {
        const msgs = await leggiNuovi(client, info);
        if (!msgs.length) continue;
        console.log(`[tg-monitor] ${userId} — poll ${info.core}: ${msgs.length} nuovi messaggi`);
        for (const msg of [...msgs].reverse()) {
          const msgId: number = (msg as any).id ?? 0;
          if (!msgId) continue;
          // Chiave dedup include destChannel: stesso messaggio va a destinazioni diverse
          const mk = `${info.core}:${msgId}:${info.destChannel ?? ''}`;
          if (processedMsgIds.has(mk)) continue;
          processedMsgIds.add(mk);
          if (msgId > info.lastMsgId) info.lastMsgId = msgId;
          const text: string = (msg as any).message ?? '';
          const urlSet = new Set<string>();
          (text.match(PRODUCT_URL_RE) ?? []).forEach((u: string) => urlSet.add(u));
          ((msg as any).entities ?? []).forEach((ent: any) => { const u = ent.url ?? ent.href ?? ''; if (u) urlSet.add(u); });
          const pollMarkup = (msg as any).replyMarkup ?? (msg as any).reply_markup;
          const pollRows: any[] = pollMarkup?.rows ?? pollMarkup?.inline_keyboard ?? [];
          for (const row of pollRows) { for (const btn of (row.buttons ?? row ?? [])) { const u = btn.url ?? ''; if (u) urlSet.add(u); } }
          const urls = [...urlSet].filter(u => { PRODUCT_URL_RE.lastIndex = 0; return PRODUCT_URL_RE.test(u); });
          if (!urls.length) continue;
          console.log(`[tg-monitor] ${userId} — poll trovati ${urls.length} link in msg ${info.core}/${msgId} destChannel=${info.destChannel ?? 'default'}`);
          const uniqueUrls: string[] = [];
          const seen = new Set<string>();
          for (const url of urls) { const clean = url.replace(/[.,;!?)]+$/, ''); if (!seen.has(clean)) { seen.add(clean); uniqueUrls.push(clean); } }
          processMessage(userId, uniqueUrls, info.autoPublish, injectEntityUrls(text, (msg as any).entities), info.destChannel, info.forceErrore, info.platformFilter).catch(e => console.error('[tg-monitor] errore processMessage (poll):', e));
        }
      } catch (e: any) {
        console.warn(`[tg-monitor] ${userId} — poll error ${info.core}: ${e.message}`);
      }
    }
    // Persiste i lastMsgId aggiornati nel DB (deduplicato per core)
    const coresUpdated = new Map<string, number>();
    for (const info of channelEntities) {
      const prev = coresUpdated.get(info.core) ?? 0;
      if (info.lastMsgId > prev) coresUpdated.set(info.core, info.lastMsgId);
    }
    for (const [core, lastId] of coresUpdated) {
      if (lastId > 0) {
        sql`INSERT INTO tg_monitor_state (user_id, channel, last_msg_id, updated_at)
            VALUES (${userId}, ${core}, ${lastId}, NOW())
            ON CONFLICT (user_id, channel)
            DO UPDATE SET last_msg_id = GREATEST(tg_monitor_state.last_msg_id, EXCLUDED.last_msg_id), updated_at = NOW()
        `.catch(() => {});
      }
    }
    } finally {
      // Il giro successivo viene sempre programmato (anche dopo un errore imprevisto), solo per il client ancora attivo.
      if (activeClients.get(userId) === client) {
        const attesa = await entro(ritmoPolling(userId, channelEntities), T_RICHIESTA, 'ritmo del polling').catch(() => isActiveHours() ? 30_000 : 5 * 60_000);
        if (activeClients.get(userId) === client) activePolls.set(userId, setTimeout(runPoll, attesa));   // un solo timer per account
      }
    }
  };
  activePolls.set(userId, setTimeout(runPoll, 30_000));   // primo giro dopo 30 s (come in fascia attiva), poi ritmo dinamico

  // Watchdog anti-zombie: ping TCP ogni 2 minuti + reconnect proattivo ogni 3h in fascia attiva.
  // Il ping rileva connessioni TCP morte (zombie dove client.connected resta true).
  // Il reconnect proattivo copre lo zombie MTProto (TCP ok ma Telegram smette di inviare update).
  let lastProactiveReconnect = Date.now();
  let pingInCorso = false;
  const watchdogId = setInterval(async () => {
    if (activeClients.get(userId) !== client) { clearInterval(watchdogId); return; } // client sostituito: watchdog spento
    if (pingInCorso) return;   // nessun ping sovrapposto
    pingInCorso = true;
    try {
      await entro(client.invoke(new Api.Ping({ pingId: BigInt(Date.now()) })), T_RICHIESTA, 'ping');
    } catch (e: any) {
      console.warn(`[tg-monitor] ${userId} — watchdog: ping fallito (${e.message}), riconnetto`);
      clearInterval(watchdogId);
      activeWatchdogs.delete(userId);
      reloadUser(userId);
      return;
    } finally { pingInCorso = false; }
    if (isActiveHours() && Date.now() - lastProactiveReconnect >= 45 * 60_000) {
      console.log(`[tg-monitor] ${userId} — watchdog: reconnect proattivo anti-zombie (45min)`);
      clearInterval(watchdogId);
      activeWatchdogs.delete(userId);
      reloadUser(userId);
    }
  }, 2 * 60_000);
  activeWatchdogs.set(userId, watchdogId);

  console.log(`[tg-monitor] ${userId} — in ascolto su ${monitoredIds.size / 2} canali (push + poll 30s/5min + watchdog 2min)`);
  return 'attivo';
}

// Messaggi nuovi di un canale per il polling: dal più recente al più vecchio (come prima), con le pagine più vecchie quando
// gli arretrati superano 50 (prima i messaggi oltre i 50 più recenti venivano saltati dopo un'interruzione).
async function leggiNuovi(client: TelegramClient, info: { entity: any; lastMsgId: number; core: string }): Promise<any[]> {
  const tutti: any[] = [];
  let offsetId = 0;
  for (let pagina = 0; pagina < PAGINE_ARRETRATI; pagina++) {
    const msgs = await entro(client.getMessages(info.entity, { limit: 50, minId: info.lastMsgId, ...(offsetId ? { offsetId } : {}) }), T_RICHIESTA, 'lettura dei messaggi') as any[];
    tutti.push(...msgs);
    if (msgs.length < 50) return tutti;
    const piuVecchio = Math.min(...msgs.map((m: any) => Number(m?.id) || Infinity));
    if (!Number.isFinite(piuVecchio) || piuVecchio <= info.lastMsgId + 1) return tutti;
    offsetId = piuVecchio;
  }
  console.warn(`[tg-monitor] arretrati del canale ${info.core} oltre ${PAGINE_ARRETRATI * 50} messaggi: recuperati i ${tutti.length} più recenti`);
  return tutti;
}

// Recupera layout e template dal DB per l'utente
async function getUserLayouts(userId: string) {
  await sql`ALTER TABLE templates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`.catch(() => {});

  const layouts = await sql<{ id: string; tipo: string; active: boolean; keyboard_id: string | null }[]>`
    SELECT id, tipo, active, keyboard_id FROM layouts WHERE user_id = ${userId} ORDER BY created_at ASC
  `;
  const baseUserId = userId.includes(':') ? userId.split(':')[0] : userId;
  const templates = await sql<{ id: string }[]>`
    SELECT id FROM templates WHERE user_id = ${baseUserId} OR user_id = ${userId}
    ORDER BY (user_id = ${userId}) DESC, updated_at DESC NULLS LAST, (config->>'canvasW' IS NOT NULL) DESC, created_at DESC LIMIT 1
  `;
  const templateId = templates[0]?.id ?? '';

  const getLayoutAndKeyboard = (platform: 'amazon' | 'aliexpress', multi = false): { layoutId: string; keyboardId: string } => {
    let found: typeof layouts[0] | undefined;
    if (multi) {
      found = layouts.find(l => l.tipo === 'multi' && l.active) ?? layouts.find(l => l.tipo === 'multi');
    } else {
      const order = platform === 'aliexpress'
        ? ['aliexpress', 'normal', 'amazon']
        : ['amazon', 'normal', 'aliexpress'];
      for (const tipo of order) {
        const match = layouts.find(l => l.tipo === tipo && l.active);
        if (match) { found = match; break; }
      }
      if (!found) {
        found = layouts.find(l => l.active && l.tipo !== 'multi')
          ?? layouts.find(l => l.tipo !== 'multi');
      }
    }
    return { layoutId: found?.id ?? '', keyboardId: String(found?.keyboard_id ?? '') };
  };

  return { getLayoutAndKeyboard, templateId };
}

// Processa un singolo URL e restituisce il post salvato, o null se fallisce
async function fetchProduct(userId: string, url: string, headers: Record<string, string>): Promise<any | null> {
  const platform: 'amazon' | 'aliexpress' = url.toLowerCase().includes('aliexpress') ? 'aliexpress' : 'amazon';
  console.log(`[tg-monitor] ${userId} — elaboro: ${url}`);

  let productRes: Response;
  try {
    productRes = await fetch(
      `http://localhost:${serverPort}/api/product`,
      { method: 'POST', headers, body: JSON.stringify({ platform, url }), redirect: 'error' }
    );
  } catch (e: any) {
    console.warn(`[tg-monitor] /api/product non raggiungibile (temporaneo) per ${url}: ${e?.message}`);
    return { _rateLimited: true, _temporaneo: 'rete' };
  }
  if (productRes.status === 429) {
    console.warn(`[tg-monitor] /api/product rate-limited (429) per ${url}`);
    return { _rateLimited: true };
  }
  // 5xx: errore temporaneo (Amazon/AliExpress o server) → si riprova come per il 429; 4xx e prodotto assente: definitivi
  if (productRes.status >= 500) {
    console.warn(`[tg-monitor] /api/product ${productRes.status} (temporaneo) per ${url}`);
    return { _rateLimited: true, _temporaneo: productRes.status };
  }
  if (!productRes.ok) {
    console.warn(`[tg-monitor] /api/product ${productRes.status} per ${url}`);
    return null;
  }
  const product = await productRes.json() as any;
  if (!product?.title) {
    console.warn(`[tg-monitor] prodotto non trovato per ${url}`);
    return null;
  }
  // Se il prodotto ha un ASIN è sicuramente Amazon, indipendentemente dall'URL sorgente
  // (es. link AliExpress che redirige a Amazon o URL con "aliexpress" nei parametri)
  const actualPlatform: 'amazon' | 'aliexpress' = product.asin ? 'amazon' : platform;
  if (actualPlatform !== platform) console.log(`[tg-monitor] ${userId} — platform corretto: ${platform}→${actualPlatform} (ASIN: ${product.asin})`);
  return { ...product, _platform: actualPlatform };
}

// Nuovi tentativi del Monitor (30/11). Valori in ms; sovrascrivibili solo per i test (variabili d'ambiente non usate in produzione).
const RIPROVE_COMPLETE = (process.env.MONITOR_RIPROVE_COMPLETE ?? '60000,120000,240000').split(',').map(Number).filter(n => n >= 0);
const RIPROVE_PARZIALI = (process.env.MONITOR_RIPROVE_PARZIALI ?? '20000,40000').split(',').map(Number).filter(n => n >= 0);
/** 'pubblica' (predefinito = comportamento attuale) oppure 'rinuncia' (alternativa disattivata, in attesa di decisione). */
const MULTI_INCOMPLETO = process.env.MONITOR_MULTI_INCOMPLETO === 'rinuncia' ? 'rinuncia' : 'pubblica';

// Messaggi rimandati perché il database non permetteva di verificare il canale (chiave → tentativi). Massimo 500 voci.
const rinviiVerifica = new Map<string, number>();

/** POST della bozza alla coda, idempotente (stesso id). 'ok' anche se era già stata inserita; errori di rete e 5xx ritentati. */
async function inviaBozza(profileId: string, corpo: string, firma: string, headers: Record<string, string>): Promise<'ok' | 'rifiutata' | 'fallita'> {
  for (let tentativo = 0; tentativo < 3; tentativo++) {
    try {
      const r = await fetch(`http://localhost:${serverPort}/api/autopost`, { method: 'POST', headers: { ...headers, 'x-generazione-canale': firma }, redirect: 'error', body: corpo, signal: AbortSignal.timeout(30_000) });
      const testo = await r.text().catch(() => '');
      if (r.ok) return 'ok';
      if (r.status === 409) return 'rifiutata';
      if (r.status < 500) { console.warn(`[tg-monitor] ${profileId} — bozza rifiutata (${r.status}): ${testo.slice(0, 120)}`); return 'rifiutata'; }
    } catch (e: any) { console.warn(`[tg-monitor] ${profileId} — inserimento bozza: errore di rete (${e?.message ?? e}), tentativo ${tentativo + 1}/3`); }
    await new Promise(r => setTimeout(r, [2000, 5000, 0][tentativo]));
  }
  return 'fallita';
}

/** All'avvio: riprende i lavori sospesi di questa istanza (messaggi da elaborare, bozze da inserire). */
async function riprendiSospesi(utenti: string[]) {
  for (const v of Sospesi.elenca()) {
    const uid = String(v.dati.userId ?? v.dati.profileId ?? '').split(':')[0];
    if (!utenti.includes(uid)) continue;
    const attesa = Math.max(5_000, v.prossimo - Date.now());
    setTimeout(async () => {
      if (v.tipo === 'messaggio') {
        const d = v.dati; processMessage(d.userId, d.urls, d.autoPublish, d.messageText, d.destChannel, d.forceErrore, d.platformFilter).catch(() => {});
      } else {
        const esito = await inviaBozza(v.dati.profileId, v.dati.corpo, v.dati.firma, internalHeaders(v.dati.profileId, true));
        if (esito === 'fallita' && v.tentativi < 5) Sospesi.salva({ ...v, tentativi: v.tentativi + 1, prossimo: Date.now() + v.tentativi * 5 * 60_000 });
        else Sospesi.rimuovi(v.chiave);
        console.log(`[tg-monitor] bozza sospesa ${v.chiave}: ${esito}`);
      }
    }, attesa);
  }
}

async function processMessage(userId: string, urls: string[], autoPublish = false, messageText = '', destChannel: string | null = null, forceErrore = false, platformFilter = 'all', tentativo = 0) {
  // ── Dedup URL-level ATOMICO (prima di qualsiasi await) ────────────────────
  // Node.js è single-thread: nessun await → nessuna race condition tra push+poll.
  // Due chiamate concorrenti con la stessa URL arrivano qui in sequenza; la seconda
  // trova già la chiave nel Set e ritorna prima di fare qualsiasi query DB.
  const urlKey = [...urls].sort().join('|');
  const urlDedupKey = `${urlKey}:${destChannel ?? ''}`;
  if (!recentlyProcessedUrls.has(userId)) recentlyProcessedUrls.set(userId, new Set());
  const urlSeen = recentlyProcessedUrls.get(userId)!;
  if (urlSeen.has(urlDedupKey)) {
    console.log(`[tg-monitor] ${userId} — dedup URL skip: ${urlKey.slice(0, 80)}`);
    return;
  }
  urlSeen.add(urlDedupKey);
  // TTL breve (5 min): blocca solo duplicati rapidi push+poll, permette retry in caso di errore
  setTimeout(() => urlSeen.delete(urlDedupKey), 5 * 60 * 1000);

  // Filtro piattaforma: scarta subito URL che non appartengono alla piattaforma selezionata
  if (platformFilter === 'amazon') {
    urls = urls.filter(u => /amazon\.|amzn\.to|amzn\.eu|amzlink\.to/i.test(u));
  } else if (platformFilter === 'aliexpress') {
    urls = urls.filter(u => /aliexpress\.com|s\.click\.aliexpress|a\.aliexpress/i.test(u));
  }
  if (!urls.length) {
    console.log(`[tg-monitor] ${userId} — skip: nessun link dopo filtro piattaforma "${platformFilter}"`);
    return;
  }

  console.log(`[tg-monitor] ${userId} — processMessage ENTER: autoPublish=${autoPublish} destChannel=${destChannel ?? 'null'} platformFilter=${platformFilter} urls=[${urls.join(', ').slice(0, 120)}]`);

  // Profilo canale: userId:destChannel. Non richiede riga settings (creata da channels.ts).
  const profileId = destChannel ? `${userId}:${destChannel}` : userId;

  // Canale di destinazione eliminato (non più nel pannello): nessuna chiamata Amazon/AliExpress, nessuna bozza.
  // In caso di errore del database si prosegue come prima (l'inserimento in coda ricontrolla comunque).
  const statoDest = await statoProfilo(sql, userId, destChannel);
  if (statoDest === 'rimosso') {
    console.log(`[tg-monitor] ${profileId} — canale non più configurato: messaggio ignorato (nessuna chiamata Amazon/AliExpress)`);
    return;
  }
  if (statoDest === 'sconosciuto') {
    // database non raggiungibile: nessuna chiamata esterna ora; il messaggio viene ripreso più tardi (max 5 volte in ~15 min)
    const chiaveSosp = `m:${userId}:${urlDedupKey}`;
    const n = (rinviiVerifica.get(urlDedupKey) ?? Sospesi.elenca().find(x => x.chiave === chiaveSosp)?.tentativi ?? 0) + 1;
    urlSeen.delete(urlDedupKey);
    if (n > 5) { rinviiVerifica.delete(urlDedupKey); Sospesi.rimuovi(chiaveSosp); console.warn(`[tg-monitor] ${profileId} — verifica canale non riuscita 5 volte: messaggio abbandonato`); return; }
    rinviiVerifica.set(urlDedupKey, n);
    if (rinviiVerifica.size > 500) rinviiVerifica.delete(rinviiVerifica.keys().next().value as string);
    // conservato anche su file: sopravvive a un riavvio (ripreso all'avvio del Monitor)
    Sospesi.salva({ chiave: chiaveSosp, tipo: 'messaggio', prossimo: Date.now() + n * 60_000, tentativi: n,
      dati: { userId, urls, autoPublish, messageText, destChannel, forceErrore, platformFilter } });
    console.warn(`[tg-monitor] ${profileId} — verifica canale non riuscita: riprovo fra ${n * 60} s`);
    setTimeout(() => processMessage(userId, urls, autoPublish, messageText, destChannel, forceErrore, platformFilter).catch(() => {}), n * 60_000);
    return;
  }
  rinviiVerifica.delete(urlDedupKey); Sospesi.rimuovi(`m:${userId}:${urlDedupKey}`);
  // generazione del canale all'inizio: se il canale viene eliminato (e magari riaggiunto) mentre lavoriamo, la coda rifiuta la bozza
  const firmaCanale = firmaGenerazione(userId, destChannel);

  // Se autopost è disabilitato nel profilo, non salvare nulla. Fallback al profilo base se secondario senza settings.
  const [settingsRow] = await sql<{ data: unknown }[]>`SELECT data FROM settings WHERE user_id = ${profileId}`.catch(() => []);
  const [baseRow] = profileId !== userId ? await sql<{ data: unknown }[]>`SELECT data FROM settings WHERE user_id = ${userId}`.catch(() => []) : [settingsRow];
  const cfgRaw = settingsRow?.data ?? baseRow?.data ?? {};
  const cfg = typeof cfgRaw === 'string' ? JSON.parse(cfgRaw) : cfgRaw as Record<string, any>;
  // Per profili secondari: se attivo non è esplicitamente impostato, eredita dal profilo base.
  // Evita che l'abilitazione di una funzione secondaria (es. autoPublishAmazon) crei un record
  // con attivo=false di default, bloccando silenziosamente il tg-monitor.
  const baseCfgRaw = profileId !== userId ? (baseRow?.data ?? {}) : cfgRaw;
  const baseCfg = typeof baseCfgRaw === 'string' ? JSON.parse(baseCfgRaw) : baseCfgRaw as Record<string, any>;
  const effectiveAttivo = cfg.attivo ?? baseCfg.attivo;
  if (!effectiveAttivo && autoPublish) {
    console.log(`[tg-monitor] ${profileId} — autopost disabilitato (attivo=${cfg.attivo} base=${baseCfg.attivo}) e canale su "pubblica subito", skip`);
    return;
  }

  // Chiamate interne per conto del profilo: token del processo, mai CRON_SECRET o indirizzo locale
  const headers = internalHeaders(profileId, true);

  // DECISIONE 01/12: senza credenziali Amazon PERSONALI (del profilo principale) le elaborazioni Amazon sono sospese: nessuna
  // richiesta, nessuna bozza; le fonti restano configurate; AliExpress invariato. Un solo avviso nel log all'ora per profilo.
  const credAmazon = resolveAmazonCredsFrom(profileId, cfg, baseCfg);
  const eAmazon = (u: string) => /amazon\.|amzn\.to|amzn\.eu|amzlink\.to/i.test(u);
  if (!credAmazon && urls.some(eAmazon)) {
    const ora = Date.now();
    if ((avvisiCredenziali.get(userId) ?? 0) < ora - 3_600_000) {
      avvisiCredenziali.set(userId, ora);
      console.warn(`[tg-monitor] ${profileId} — credenziali Amazon personali non configurate: link Amazon NON elaborati (fonti conservate; avviso ripetuto al massimo ogni ora)`);
    }
    if (urls.every(eAmazon)) return;
  }

  const { getLayoutAndKeyboard, templateId } = await getUserLayouts(profileId);
  console.log(`[tg-monitor] ${profileId} — templateId=${templateId || '(nessuno)'}`);
  // Processa tutti i link in parallelo — mantiene _urlIdx per abbinare coupon per sezione
  const rawProductsRaw: any[] = await Promise.all(urls.map(async (u, urlIdx) => {
    if (!credAmazon && eAmazon(u)) return null;   // link Amazon senza credenziali personali: nessuna richiesta
    const p = await fetchProduct(profileId, u, headers);
    return p ? { ...p, _urlIdx: urlIdx } : null;
  }));
  // Risposta parziale (multi): si riprovano SOLO i link con errore temporaneo (429, 5xx, rete), al massimo
  // RIPROVE_PARZIALI volte, conservando i prodotti già recuperati. Errori definitivi (4xx, prodotto assente) non si riprovano.
  const haRecuperati = () => rawProductsRaw.some((p: any) => p && !p._rateLimited);
  for (let r = 0; r < RIPROVE_PARZIALI.length && haRecuperati() && rawProductsRaw.some((p: any) => p?._rateLimited); r++) {
    const daRiprovare = rawProductsRaw.map((p, i) => (p?._rateLimited ? i : -1)).filter(i => i >= 0);
    console.warn(`[tg-monitor] ${profileId} — ${daRiprovare.length}/${urls.length} link con errore temporaneo: nuovo tentativo ${r + 1}/${RIPROVE_PARZIALI.length} tra ${RIPROVE_PARZIALI[r] / 1000}s (prodotti già recuperati conservati)`);
    await new Promise(res => setTimeout(res, RIPROVE_PARZIALI[r]));
    await Promise.all(daRiprovare.map(async i => { const p = await fetchProduct(profileId, urls[i], headers); rawProductsRaw[i] = p ? { ...p, _urlIdx: i } : null; }));
  }
  const persiTemporanei = rawProductsRaw.filter((p: any) => p?._rateLimited).length;
  const isRateLimited = persiTemporanei > 0;
  const rawProducts = rawProductsRaw.filter((p: any) => p && !p._rateLimited);
  if (!rawProducts.length) {
    if (isRateLimited) {
      if (tentativo + 1 >= RIPROVE_COMPLETE.length + 1) {
        console.warn(`[tg-monitor] ${profileId} — errori temporanei anche dopo ${tentativo} nuovi tentativi: messaggio abbandonato (${urlKey.slice(0, 80)})`);
        return;
      }
      const attesa = RIPROVE_COMPLETE[tentativo];
      // Rimuovi dal dedup in modo che il retry possa passare; il retry conserva TUTTI i parametri del canale
      urlSeen.delete(urlDedupKey);
      console.warn(`[tg-monitor] ${profileId} — Creators API rate limited, retry ${tentativo + 1}/${RIPROVE_COMPLETE.length} in ${attesa / 1000}s per: ${urlKey.slice(0, 80)}`);
      setTimeout(() => processMessage(userId, urls, autoPublish, messageText, destChannel, forceErrore, platformFilter, tentativo + 1)
        .catch(e => console.error('[tg-monitor] errore retry rate-limit:', e.message)), attesa);
    }
    return;
  }
  if (persiTemporanei > 0) {
    if (MULTI_INCOMPLETO === 'rinuncia') {
      console.warn(`[tg-monitor] ${profileId} — ${persiTemporanei} prodotti non recuperabili (errori temporanei): messaggio non pubblicato (MONITOR_MULTI_INCOMPLETO=rinuncia)`);
      return;
    }
    // DECISIONE (revisione 2): si pubblicano i prodotti recuperati — ≥2 multiprodotto, 1 offerta singola, 0 nulla (sopra)
    console.warn(`[tg-monitor] ${profileId} — ${persiTemporanei} prodotti non recuperati dopo i nuovi tentativi: pubblicazione con ${rawProducts.length} prodotti (${rawProducts.length > 1 ? 'multiprodotto' : 'offerta singola'})`);
  }
  // motivo di esclusione per ogni link non pubblicato (nessun dato riservato: solo posizione, dominio e tipo di errore)
  rawProductsRaw.forEach((p: any, i: number) => {
    if (p && !p._rateLimited) return;
    let dominio = ''; try { dominio = new URL(urls[i]).hostname; } catch { dominio = 'link non valido'; }
    console.warn(`[tg-monitor] ${profileId} — escluso link ${i + 1}/${urls.length} (${dominio}): ${p?._rateLimited ? 'errore temporaneo dopo i nuovi tentativi' : 'prodotto non recuperabile (errore definitivo o non riconosciuto)'}`);
  });

  // Deduplica per productId/ASIN: due URL diversi (es. amzlink.to + amazon.it/dp/ con ref= differente)
  // possono risolvere allo stesso prodotto e causare post duplicati
  const seenPids = new Set<string>();
  const products = rawProducts.filter((p: any) => {
    const pid = (p.asin ?? p.productId ?? '').toString();
    if (!pid || seenPids.has(pid)) {
      if (pid) console.log(`[tg-monitor] ${profileId} — dedup prodotto duplicato: ${pid}`);
      return false;
    }
    seenPids.add(pid);
    return true;
  });
  if (!products.length) return;

  // isMulti basato sui prodotti reali trovati, non sugli URL (es. link cashback non è un prodotto)
  const isMulti = products.length > 1;
  // hadMultipleUrls: true se il messaggio originale aveva >1 URL, anche se solo 1 ha risolto.
  // Serve per non applicare textOriginalPrice dal testo quando il prezzo si riferisce a un altro prodotto.
  const hadMultipleUrls = urls.length > 1;

  const productIds = products.map((p: any) => (p.asin ?? p.productId ?? '').toString()).filter(Boolean);

  // ── Dedup in-memory per-canale (atomico nel single-thread Node.js) ───────
  if (productIds.length > 0) {
    if (!recentlyProcessedProducts.has(profileId)) recentlyProcessedProducts.set(profileId, new Set());
    const userSeen = recentlyProcessedProducts.get(profileId)!;
    const chKey = (id: string) => `${id}:${destChannel ?? ''}`;
    if (productIds.some(id => userSeen.has(chKey(id)))) {
      console.log(`[tg-monitor] ${profileId} — dedup in-memory skip: ${productIds.join(',')} ch=${destChannel ?? 'default'}`);
      return;
    }
    productIds.forEach(id => {
      userSeen.add(chKey(id));
      setTimeout(() => userSeen.delete(chKey(id)), 24 * 60 * 60 * 1000);
    });
  }

  // ── Dedup DB per-canale (backup post-riavvio PM2) ─────────────────────────
  if (productIds.length > 0 && await wasRecentlyQueuedDB(profileId, productIds, destChannel)) {
    console.log(`[tg-monitor] ${profileId} — dedup DB skip: ${productIds.join(',')} ch=${destChannel ?? 'default'}`);
    return;
  }

  console.log(`[tg-monitor] ${profileId} — ${isMulti ? 'post multiplo' : 'post singolo'} con ${products.length}/${urls.length} prodotti`);

  // Estrai coupon e prezzo dal testo del messaggio originale
  const { couponCode: textCoupon, textPrice, textOriginalPrice, textCountry } = extractCouponFromText(messageText);
  if (textCoupon || textOriginalPrice || textCountry) console.log(`[tg-monitor] ${userId} — da testo: coupon="${textCoupon || '-'}" prezzoFinale=${textPrice || '-'} prezzoPrecedente=${textOriginalPrice || '-'} paese="${textCountry || '-'}"`);

  // Per post multi-prodotto: estrai coupon per sezione di testo (una per URL).
  // Il testo del canale sorgente ha coupon specifici per ogni prodotto (es. P20PDAMZ, P15ITJUN)
  // che sono più precisi del coupon generico restituito dall'API (es. PROSCENIC per tutti).
  // Stessa sezione usata anche per prezzi e "spunta il box coupon" di ogni prodotto.
  const BOX_COUPON_RE = /spunta|box\s*["“”']?\s*coupon|coupon\s+(?:in|nella|sulla)\s+pagina|attiva\s+(?:il\s+)?coupon|abilita\s+(?:il\s+)?coupon|applica\s+(?:il\s+)?coupon/i;
  const textCouponsPerUrl: string[] = [];
  const sectionsPerUrl: { price: number; orig: number; box: boolean; found: boolean }[] = [];
  if (isMulti || hadMultipleUrls) {
    let remaining = messageText;
    for (const url of urls) {
      const urlPos = remaining.indexOf(url);
      const sectionEnd = urlPos >= 0 ? urlPos + url.length : remaining.length;
      const section = remaining.slice(0, sectionEnd);
      const { couponCode, textPrice: sp, textOriginalPrice: so } = extractCouponFromText(section);
      textCouponsPerUrl.push(couponCode);
      // found=false se l'URL non è nel testo: la sezione sarebbe il resto del messaggio, inaffidabile
      sectionsPerUrl.push({ price: sp, orig: so, box: BOX_COUPON_RE.test(section), found: urlPos >= 0 });
      if (urlPos >= 0) remaining = remaining.slice(urlPos + url.length);
    }
    if (textCouponsPerUrl.some(Boolean)) console.log(`[tg-monitor] ${userId} — coupon per URL: ${textCouponsPerUrl.map((c, i) => `url${i}="${c || '-'}"`).join(' ')}`);
  }

  // Rileva errori di prezzo nel testo sorgente → imposta {custom}
  // Riconoscimento errori di prezzo (C2): rilevaErrorePrezzo, livello modulo
  const detectedCustom = (forceErrore || rilevaErrorePrezzo(messageText)) ? '❌ERRORE DI PREZZO❌' : '';
  if (detectedCustom) console.log(`[tg-monitor] ${profileId} — rilevato errore di prezzo${forceErrore ? ' (forzato dal canale)' : ' nel testo sorgente'}`);

  // Costruisce e salva ogni post
  const savedPosts: any[] = [];
  for (const product of products) {
    const platform: 'amazon' | 'aliexpress' = product._platform;
    const { layoutId, keyboardId } = getLayoutAndKeyboard(platform, isMulti);

    // Coupon: per post singolo l'API ha priorità (clip coupon Amazon preciso).
    // Per post multi-prodotto il testo ha priorità: ogni prodotto ha il suo coupon specifico
    // nel canale sorgente, più preciso del coupon generico del brand restituito dall'API.
    // Fallback al coupon globale solo se nessuna sezione ne ha uno proprio (es. coupon unico
    // in fondo al post valido per tutti). Se le sezioni hanno coupon specifici, un prodotto
    // senza coupon nella sua sezione resta senza (prima ereditava quello di un altro prodotto).
    const anySectionCoupon = textCouponsPerUrl.some(Boolean);
    // REVISIONE 2: anche un'offerta singola nata da un messaggio con più link (gli altri prodotti esclusi) usa la SUA sezione
    // di testo, mai il coupon di un prodotto escluso; per i singoli resta la priorità del coupon della pagina/API.
    const urlTextCoupon = (isMulti || hadMultipleUrls)
      ? (textCouponsPerUrl[(product as any)._urlIdx ?? 0] || (anySectionCoupon ? '' : textCoupon))
      : textCoupon;
    const finalCoupon   = isMulti ? (urlTextCoupon || product.coupon) : (product.coupon || urlTextCoupon);
    // couponBox può essere true anche senza product.coupon (coupon rilevato ma senza importo numerico)
    const section = (isMulti || hadMultipleUrls) ? sectionsPerUrl[(product as any)._urlIdx ?? 0] : undefined;
    // Multi: box coupon solo se la sezione del prodotto lo dice ("✂️ Spunta il box coupon") e
    // non c'è già un codice coupon da mostrare.
    const finalBoxcoupon = !isMulti ? (product.couponBox ?? false) : (!!section?.found && section.box && !finalCoupon);

    // Prezzi: per post singolo il testo ha priorità sull'API (più preciso).
    // Per post multi-prodotto (isMulti O hadMultipleUrls) NON si sovrascrive: il prezzo nel testo
    // potrebbe riferirsi a un solo prodotto e verrebbe applicato sbagliato agli altri.
    // hadMultipleUrls copre il caso in cui un prodotto fallisce l'API e isMulti diventa false.
    let finalOriginalPrice   = product.originalPrice ?? 0;
    let finalDiscountedPrice = product.discountedPrice ?? 0;
    if (!isMulti && !hadMultipleUrls && textPrice > 0) {
      console.log(`[tg-monitor] ${userId} — prezzi da testo: scontato=${textPrice} precedente=${textOriginalPrice || '(non trovato)'} | API: scontato=${finalDiscountedPrice} precedente=${finalOriginalPrice}`);
      finalDiscountedPrice = textPrice;
      if (textOriginalPrice > textPrice) finalOriginalPrice = textOriginalPrice;
    } else if (!isMulti && !hadMultipleUrls && textOriginalPrice > 0 && textOriginalPrice > finalDiscountedPrice) {
      console.log(`[tg-monitor] ${userId} — prezzo precedente da testo: ${textOriginalPrice} (API aveva orig=${finalOriginalPrice})`);
      finalOriginalPrice = textOriginalPrice;
    } else if (section?.found && section.price > 0) {
      // Multi: prezzi dalla sezione del prodotto, con controllo di coerenza rispetto all'API
      // (se la sezione è disallineata, es. link in cima al blocco, i prezzi sarebbero di un altro prodotto).
      const api = finalDiscountedPrice;
      const plausible = api <= 0 || (section.price >= api * 0.4 && section.price <= api * 1.25);
      if (plausible) {
        console.log(`[tg-monitor] ${userId} — prezzi da sezione url${(product as any)._urlIdx}: scontato=${section.price} precedente=${section.orig || '-'} | API: scontato=${api} precedente=${finalOriginalPrice}`);
        finalDiscountedPrice = section.price;
        if (section.orig > section.price) finalOriginalPrice = section.orig;
      } else {
        console.log(`[tg-monitor] ${userId} — prezzo sezione url${(product as any)._urlIdx} (${section.price}) incoerente con API (${api}) → uso API`);
      }
    }

    // Sicurezza: se i due prezzi sono uguali (o il precedente è minore), non mostrare "X invece di X"
    if (finalOriginalPrice > 0 && finalOriginalPrice <= finalDiscountedPrice) {
      console.log(`[tg-monitor] ${userId} — prezzo precedente (${finalOriginalPrice}) <= scontato (${finalDiscountedPrice}), azzerato per evitare "X invece di X"`);
      finalOriginalPrice = 0;
    }

    // Fallback: se il prezzo precedente non è stato trovato, stima +33% del prezzo scontato
    if (finalOriginalPrice <= 0 && finalDiscountedPrice > 0) {
      finalOriginalPrice = parseFloat((finalDiscountedPrice * 1.33).toFixed(2));
      console.log(`[tg-monitor] ${userId} — prezzo precedente non trovato, fallback +33%: scontato=${finalDiscountedPrice} → stimato=${finalOriginalPrice}`);
    }

    if (finalDiscountedPrice <= 0) {
      console.log(`[tg-monitor] ${userId} — skip: prodotto non disponibile (prezzo 0) — "${product.title?.slice(0, 50) ?? product.productId}"`);
      continue;
    }

    const finalDiscountPercent = finalOriginalPrice > finalDiscountedPrice
      ? Math.round((1 - finalDiscountedPrice / finalOriginalPrice) * 100)
      : (product.discountPercent ?? 0);

    const post = {
      id:              crypto.randomUUID(),
      platform,
      sourceUrl:       product.affiliateUrl ?? product.sourceUrl ?? '',
      productId:       product.asin ?? product.productId ?? '',
      title:           product.title ?? '',
      image:           product.image ?? '',
      originalPrice:   finalOriginalPrice,
      discountedPrice: finalDiscountedPrice,
      discountPercent: finalDiscountPercent,
      customText:      detectedCustom,
      isHistoricalLow: product.isHistoricalLow ?? false,
      templateId,
      layoutId,
      keyboardId,
      emoji:           product.emoji ?? '',
      shipFromCountry: product.shipFromCountry ?? (textCountry || null),
      stelle:          product.stelle ?? '',
      recensioni:      product.recensioni ?? '',
      cat:             product.cat ?? '',
      author:          product.author ?? '',
      coupon:          finalCoupon,
      boxcoupon:       finalBoxcoupon,
      checkout:        product.checkout ?? '',
    };

    const postRes = await fetch(`http://localhost:${serverPort}/api/posts`, {
      method: 'POST', headers, body: JSON.stringify(post), redirect: 'error',
    });
    if (!postRes.ok) { console.warn('[tg-monitor] errore salvataggio post:', await postRes.text()); continue; }
    savedPosts.push(await postRes.json());
  }

  if (!savedPosts.length) return;

  // Aggiunge alla coda: tutti i post in un unico elemento (singolo o multiplo)
  // Stesso id a ogni tentativo: un secondo inserimento della stessa bozza è impossibile (chiave primaria).
  // 5xx (es. database momentaneamente non raggiungibile) → fino a 3 tentativi, l'offerta non va persa per un errore breve.
  // id deterministico: un nuovo tentativo (anche dopo un riavvio o una risposta persa) non crea una seconda bozza
  const queueId = Sospesi.idBozza(profileId, destChannel, urlKey);
  const queueBody = JSON.stringify({
    id: queueId,
    posts: savedPosts,
    status: 'draft',
    scheduled: null,
    immediate: autoPublish,
    destChannel: destChannel ?? undefined,
  });
  const esitoCoda = await inviaBozza(profileId, queueBody, firmaCanale, headers);
  if (esitoCoda === 'rifiutata') { console.log(`[tg-monitor] ${profileId} — canale eliminato durante l'elaborazione: bozza non creata`); return; }
  if (esitoCoda === 'fallita') {
    // errore di rete o 5xx ripetuti: la bozza pronta (nessuna nuova chiamata Amazon) è conservata su file e ritentata
    const voce = { chiave: `b:${queueId}`, tipo: 'bozza' as const, prossimo: Date.now() + 2 * 60_000, tentativi: 1, dati: { profileId, corpo: queueBody, firma: firmaCanale, autoPublish } };
    if (!Sospesi.salva(voce)) {
      // disco non scrivibile: il lavoro non è perso né considerato completato → nuovo tentativo in memoria fra 2 min
      setTimeout(() => { inviaBozza(profileId, queueBody, firmaCanale, headers).then(e => console.log(`[tg-monitor] bozza ${queueId} (solo in memoria): ${e}`)); }, 2 * 60_000);
    }
    console.warn(`[tg-monitor] ${profileId} — bozza non inserita, conservata per un nuovo tentativo`);
    return;
  }

  const titles = savedPosts.map((p: any) => p.title?.slice(0, 40)).join(' + ');
  if (autoPublish) {
    console.log(`[tg-monitor] ${userId} — ⚡ pubblica subito: "${titles}"`);
    // Ritenta fino a 3 volte con backoff — il fire-and-forget semplice può fallire silenziosamente
    (async () => {
      for (let i = 0; i < 3; i++) {
        try {
          const r = await fetch(`http://localhost:${serverPort}/api/autopost/publish`, {
            method: 'POST', headers, body: JSON.stringify({}), redirect: 'error',
          });
          if (r.ok) return;
          console.warn(`[tg-monitor] trigger publish tentativo ${i + 1} fallito: HTTP ${r.status}`);
        } catch (e: any) {
          console.warn(`[tg-monitor] trigger publish tentativo ${i + 1} errore: ${e.message}`);
        }
        await new Promise(r => setTimeout(r, 2000 * (i + 1)));
      }
    })().catch(() => {});
  } else {
    console.log(`[tg-monitor] ${userId} — ✅ ${isMulti ? 'multiplo' : 'singolo'} in coda: "${titles}"`);
  }
}

/** Solo per i test: elaborazione di un messaggio come la farebbe il Monitor. */
export const _processMessage = processMessage;
export const _ritmoPolling = ritmoPolling;
/** Solo per i test: client Telegram simulato, stato interno, avvio dell'insieme degli account. */
export function _impostaFabbricaClient(f: FabbricaClient | null) { fabbricaClient = f ?? fabbricaReale; }
export function _statoMonitor() { return { attivi: [...activeClients.keys()], inAvvio: [...clientInAvvio.keys()], sequenze: [...sequenze.keys()], riprove: [...riprovaAvvio.entries()].map(([u, r]) => [u, r.n]), polling: [...activePolls.keys()], watchdog: [...activeWatchdogs.keys()], gestiti: [...utentiGestiti] }; }
export const _startAll = startAll;
export const _supervisiona = supervisiona;
export const _stopUser = stopUser;
export { reloadUser as _reloadUser, getActiveClient as _getActiveClient };
export function _azzeraRitmo() { ritmoCache.clear(); }
