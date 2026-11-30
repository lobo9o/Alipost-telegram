import crypto from 'crypto';
import { parsePriceText } from '../lib/parsePrice.js';
import type { AmazonCreds } from '../lib/amazonCreds.js';
import { getCreatorsToken, creatorsFetch, LEGACY_PACING_MS, fingerprint, gestoreAttivo } from '../lib/amazonToken.js';
import { controllaPrezzi, type AccountAmazon, type EsitoPrezzo, type StatoPrezzo } from '../lib/prezziRaggruppati.js';
import type { PrioritaRichiesta } from '../lib/amazonGestore.js';


const MARKETPLACE_DOMAINS: Record<string, string> = {
  IT: 'www.amazon.it', US: 'www.amazon.com', DE: 'www.amazon.de',
  FR: 'www.amazon.fr', ES: 'www.amazon.es', UK: 'www.amazon.co.uk',
  JP: 'www.amazon.co.jp', CA: 'www.amazon.ca',
};

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

async function getAmazonToken(credentialId: string, credentialSecret: string, version: string): Promise<string> {
  return getCreatorsToken(credentialId, credentialSecret, version);
}

async function fetchAmazonPrice(asin: string, credentialId: string, credentialSecret: string, partnerTag: string, version: string, marketplaceCode: string, segnalaErroriApi = false): Promise<number | null> {
  const domain = MARKETPLACE_DOMAINS[marketplaceCode] ?? 'www.amazon.it';
  const token = await getAmazonToken(credentialId, credentialSecret, version);
  const res = await creatorsFetch('https://creatorsapi.amazon/catalog/v1/getItems', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'x-marketplace': domain, 'User-Agent': 'creatorsapi-nodejs-sdk/1.2.0' },
    body: JSON.stringify({ itemIds: [asin], partnerTag, partnerType: 'associates', resources: ['offersV2.listings.price'] }),
  }, 'getItems', { pacingMs: LEGACY_PACING_MS });
  // 429/5xx/altro: errore dell'API, NON prova che l'offerta sia scaduta → nessuna decisione (prima: ripiego sulla pagina)
  if (!res.ok) throw new Error(`Creators API ${res.status}`);
  const data = await res.json() as any;
  const items = (data?.itemsResult?.items ?? data?.ItemsResult?.Items) as any[];
  const listings = items?.[0]?.offersV2?.listings;
  const price = listings?.[0]?.price?.money?.amount;
  return price != null ? Number(price) : null;
}

function aliSign(params: Record<string, string>, secret: string): string {
  const sorted = Object.keys(params).sort();
  const str = secret + sorted.map(k => `${k}${params[k]}`).join('') + secret;
  return crypto.createHash('md5').update(str, 'utf8').digest('hex').toUpperCase();
}

function aliTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

async function fetchAliPrice(productId: string, appKey: string, appSecret: string, trackingId: string, country: string): Promise<number | null> {
  const currencyMap: Record<string, string> = { IT: 'EUR', US: 'USD', DE: 'EUR', FR: 'EUR', ES: 'EUR', UK: 'GBP' };
  const currency = currencyMap[country.toUpperCase()] ?? 'EUR';
  const params: Record<string, string> = {
    app_key: appKey.trim(), method: 'aliexpress.affiliate.productdetail.get',
    sign_method: 'md5', timestamp: aliTimestamp(), v: '2.0',
    product_ids: productId, target_currency: currency, target_language: 'IT',
    tracking_id: trackingId, fields: 'product_id,target_sale_price',
  };
  params.sign = aliSign(params, appSecret.trim());
  const res = await fetch('https://api-sg.aliexpress.com/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) return null;
  const json = await res.json() as any;
  if (json.error_response) return null;
  const product = json?.aliexpress_affiliate_productdetail_get_response?.resp_result?.result?.products?.product?.[0];
  if (!product) return null;
  return parseFloat(String(product.target_sale_price ?? 0)) || null;
}

export interface PriceCheckResult {
  valid: boolean;
  /** true = prezzo non verificabile (429, 500, timeout, errore di rete): nessuna decisione, nessun ripiego. */
  nonVerificato?: boolean;
  reason?: string;
  currentPrice?: number;
}

// Soglia: se il prezzo attuale supera il prezzo scontato di più dell'8%, l'offerta è scaduta
// (8% copre offerte dal ~7% di sconto in su; 15% era troppo permissivo per sconti piccoli)
const PRICE_TOLERANCE = 0.08;

/** Decisione sulla scadenza (criteri invariati rispetto a prima). */
export function valutaPrezzo(post: Record<string, any>, currentPrice: number): PriceCheckResult {
  const storedPrice = Number(post.discountedPrice);
  const originalPrice = Number(post.originalPrice ?? 0);
  const isErrorePrezzo = String(post.customText ?? '').toUpperCase().includes('ERRORE');

  if (isErrorePrezzo) {
    // Per errori di prezzo il "prezzo originale" non è affidabile (il prezzo può
    // ripristinarsi a un valore diverso da quello indicato nel post). Termina se
    // il prezzo attuale supera del 50% il prezzo errato: qualsiasi rientro significativo
    // indica che l'errore è stato corretto da Amazon.
    if (currentPrice > storedPrice * 1.5) {
      return {
        valid: false,
        reason: `Errore prezzo rientrato: ${currentPrice.toFixed(2)} > soglia ${(storedPrice * 1.5).toFixed(2)} (1.5× prezzo errore ${storedPrice.toFixed(2)})`,
        currentPrice,
      };
    }
  } else if (originalPrice > storedPrice * 1.10) {
    // Offerta normale: termina se il prezzo è tornato al 95% o più del prezzo originale.
    // La tolleranza del 5% copre piccole fluttuazioni (es. 7.26 vs originale 7.33).
    if (currentPrice > originalPrice * 0.95) {
      return {
        valid: false,
        reason: `Offerta scaduta: ${currentPrice.toFixed(2)} ≥ 95% del prezzo originale ${originalPrice.toFixed(2)}`,
        currentPrice,
      };
    }
  }
  // Senza originalPrice utile: non terminare su variazione di prezzo (troppi falsi positivi).
  // La terminazione avviene solo tramite scraping "non disponibile" (vedi sopra).

  // Fallback senza originalPrice utile: termina se il prezzo attuale è almeno 3× quello pubblicato.
  // Copre errori di prezzo non marcati come ERRORE (es. salvato 100€, attuale 763€ = 7.6×).
  if (currentPrice > storedPrice * 3) {
    return {
      valid: false,
      reason: `Prezzo rientrato: ${currentPrice.toFixed(2)} > 3× il prezzo pubblicato (${storedPrice.toFixed(2)})`,
      currentPrice,
    };
  }

  return { valid: true, currentPrice };
}

export async function checkPostPrice(
  post: Record<string, any>,
  cfg: Record<string, any>,
  /**
   * Credenziali già risolte con lib/amazonCreds (master → .env).
   * undefined = comportamento storico (credenziali lette da cfg, poi .env).
   * null = nessuna credenziale disponibile → controllo non eseguibile ({ valid: true }).
   */
  amazonCreds?: AmazonCreds | null,
  /** Prezzo già recuperato con una GetItems raggruppata (stesso account): evita una seconda richiesta. */
  prezzoNoto?: { stato: StatoPrezzo; prezzo: number | null },
  opts: { segnalaErroriApi?: boolean } = {},
): Promise<PriceCheckResult> {
  const storedPrice  = Number(post.discountedPrice);
  const originalPrice = Number(post.originalPrice ?? 0);
  if (!storedPrice) return { valid: false, reason: 'Prezzo non disponibile (0)' };

  try {
    let currentPrice: number | null = null;

    if (post.platform === 'amazon' && post.productId) {
      let credentialId: string, credentialSecret: string, apiTag: string, version: string, marketplaceCode: string;
      if (amazonCreds !== undefined) {
        if (!amazonCreds) return { valid: true };
        ({ credentialId, credentialSecret, apiPartnerTag: apiTag, version, marketplaceCode } = amazonCreds);
      } else {
        const userHasCreds = !!(cfg.amazon?.credentialId && cfg.amazon?.credentialSecret);
        credentialId     = cfg.amazon?.credentialId     || process.env.AMAZON_CREDENTIAL_ID     || '';
        credentialSecret = cfg.amazon?.credentialSecret || process.env.AMAZON_CREDENTIAL_SECRET || '';
        apiTag           = userHasCreds ? (cfg.amazon?.affiliateTag || '') : (process.env.AMAZON_AFFILIATE_TAG || '');
        version          = cfg.amazon?.version          || process.env.AMAZON_VERSION            || '2.2';
        marketplaceCode  = (cfg.amazon?.marketplace     || process.env.AMAZON_MARKETPLACE        || 'IT').toUpperCase();
      }

      if (!credentialId || !credentialSecret || !apiTag) return { valid: true };

      if (prezzoNoto) {
        // limite/errore dell'API: nessuna decisione (l'offerta resta aperta e verrà ricontrollata)
        if (prezzoNoto.stato === 'limite' || prezzoNoto.stato === 'errore') return { valid: true, nonVerificato: true };
        currentPrice = prezzoNoto.stato === 'ok' ? prezzoNoto.prezzo : null;   // senza prezzo / non restituito → come oggi
      } else currentPrice = await withTimeout(
        fetchAmazonPrice(post.productId, credentialId, credentialSecret, apiTag, version, marketplaceCode),
        10_000,
      );

    } else if (post.platform === 'aliexpress' && post.productId) {
      const appKey     = cfg.aliexpress?.appKey     || process.env.ALIEXPRESS_APP_KEY     || '';
      const appSecret  = cfg.aliexpress?.appSecret  || process.env.ALIEXPRESS_APP_SECRET  || '';
      const trackingId = cfg.aliexpress?.trackingId || process.env.ALIEXPRESS_TRACKING_ID || '';
      const country    = cfg.aliexpress?.targetCountry || process.env.ALIEXPRESS_COUNTRY   || 'IT';

      if (!appKey || !appSecret || !trackingId) return { valid: true };

      currentPrice = await withTimeout(
        fetchAliPrice(post.productId, appKey, appSecret, trackingId, country),
        10_000,
      );
    }

    if (currentPrice === null) {
      // API non ha restituito prezzo → scrape pagina per verificare disponibilità e prezzo
      if (post.platform === 'amazon' && post.productId) {
        const mktCode = (cfg.amazon?.marketplace || 'IT').toUpperCase();
        const domain = MARKETPLACE_DOMAINS[mktCode] ?? 'www.amazon.it';
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 8000);
          const r = await fetch(`https://${domain}/dp/${post.productId}`, {
            signal: ctrl.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'Accept-Language': 'it-IT,it;q=0.9' },
          });
          clearTimeout(t);
          if (r.ok) {
            const html = await r.text();
            // Solo messaggi di pagina-intera che indicano prodotto completamente esaurito.
            // "non è disponibile" è troppo generico: appare anche per varianti o date di consegna.
            const unavailable =
              /attualmente non disponibile\.\s*Non sappiamo quando/i.test(html) ||
              /currently unavailable\.\s*We don't know when/i.test(html) ||
              /temporaneamente esaurito\.\s*Non sappiamo quando/i.test(html);
            if (unavailable) {
              return { valid: false, reason: 'Prodotto non più disponibile (scrape)' };
            }
            // Estrai prezzo corrente dalla pagina e confronta con quello salvato
            const parsePx = parsePriceText; // gestisce le migliaia (prima: "1.099,00" → 1,099)
            let scraped = 0;
            const offscreen = [...html.matchAll(/class="a-offscreen">([^<]+)</g)];
            if (offscreen[0]) scraped = parsePx(offscreen[0][1]);
            if (!scraped) {
              const ldM = html.match(/"@type"\s*:\s*"Offer"[^}]*?"price"\s*:\s*"?([\d]+(?:[.,][\d]+)*)"?/);
              if (ldM) scraped = parsePx(ldM[1]);
            }
            if (!scraped) {
              const cpM = html.match(/"priceAmount"\s*:\s*([\d]+(?:\.\d+)?)/);
              if (cpM) scraped = parseFloat(cpM[1]) || 0;
            }
            if (scraped > 0) {
              currentPrice = scraped;
            }
          }
        } catch { /* ignora — fallisce silenziosamente */ }
      }
      if (currentPrice === null) return { valid: true }; // impossibile verificare → considera valido
    }

    return valutaPrezzo(post, currentPrice);

  } catch (e) {
    // Timeout o errore API → pubblica comunque (fail open)
    console.warn('[priceCheck] errore, skip check:', e instanceof Error ? e.message : e);
    return { valid: true, nonVerificato: true };
  }
}

// ── Controlli raggruppati: fino a 10 ASIN per GetItems, solo richieste dello stesso account (lib/prezziRaggruppati.ts) ──
// Spento per impostazione predefinita; efficace solo con il gestore attivo (senza gestore le richieste più fitte aumentano i 429)
export const raggruppamentoAttivo = () => ['on', '1', 'true'].includes(String(process.env.AMAZON_RAGGRUPPA ?? '').toLowerCase()) && gestoreAttivo();

export async function prezziRaggruppatiAmazon(
  posts: { id: string; productId: string }[], creds: AmazonCreds, priorita: PrioritaRichiesta,
): Promise<Map<string, EsitoPrezzo>> {
  const domain = MARKETPLACE_DOMAINS[creds.marketplaceCode] ?? 'www.amazon.it';
  const account: AccountAmazon = { impronta: fingerprint(creds.credentialId), credentialId: creds.credentialId, credentialSecret: creds.credentialSecret,
    version: creds.version, marketplace: domain, partnerTag: creds.apiPartnerTag };
  const richieste = posts.filter(p => p.productId).map(p => ({ postId: String(p.id), asin: String(p.productId), account }));
  return controllaPrezzi(richieste, async (g, asin) => {
    const token = await getAmazonToken(g.account.credentialId, g.account.credentialSecret, g.account.version);
    const res = await creatorsFetch('https://creatorsapi.amazon/catalog/v1/getItems', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'x-marketplace': g.account.marketplace, 'User-Agent': 'creatorsapi-nodejs-sdk/1.2.0' },
      body: JSON.stringify({ itemIds: asin, partnerTag: g.account.partnerTag, partnerType: 'associates', resources: g.risorse }),
    }, 'getItems', { priorita });
    return { status: res.status, corpo: res.ok ? await res.json().catch(() => undefined) : undefined };
  });
}
