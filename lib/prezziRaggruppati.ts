// Controlli prezzo raggruppati: una GetItems per fino a 10 ASIN (limite documentato della Creators API; una richiesta conta
// come una sola transazione). Si raggruppano SOLO richieste dello stesso account (stessa credenziale), versione,
// marketplace, partnerTag e risorse: una risposta aggiorna solo i post di quel gruppo, mai dati di un altro account.
// Lo stesso ASIN chiesto da più post dello stesso gruppo viene richiesto una volta sola.
// Il ripiego sulla pagina (scraping) per gli articoli non accessibili NON è qui: resta il comportamento attuale del chiamante.

import crypto from 'crypto';

export const MAX_ASIN_PER_GETITEMS = 10;

export interface AccountAmazon {
  impronta: string;            // impronta della credenziale (mai il valore)
  credentialId: string; credentialSecret: string; version: string;
  marketplace: string;         // es. www.amazon.it
  partnerTag: string;
}
export interface RichiestaPrezzo { postId: string; asin: string; account: AccountAmazon }
export type StatoPrezzo = 'ok' | 'senza-prezzo' | 'non-accessibile' | 'non-restituito' | 'limite' | 'errore';
export interface EsitoPrezzo { postId: string; asin: string; prezzo: number | null; stato: StatoPrezzo }
export interface Gruppo { chiave: string; account: AccountAmazon; risorse: string[]; asin: string[]; postPerAsin: Map<string, string[]> }
export type ChiamaGetItems = (g: Gruppo, asin: string[]) => Promise<{ status: number; corpo?: any }>;

const RISORSE_PREZZO = ['offersV2.listings.price'];

export function raggruppa(richieste: RichiestaPrezzo[], risorse = RISORSE_PREZZO): Gruppo[] {
  const gruppi = new Map<string, Gruppo>();
  for (const r of richieste) {
    const a = r.account;
    // chiave: hash completo della credenziale (mai registrato) + versione, marketplace, tag, risorse
    const cred = crypto.createHash('sha256').update(`${a.version}\0${a.credentialId}\0${a.credentialSecret}`).digest('hex');
    const chiave = [cred, a.version, a.marketplace, a.partnerTag, risorse.join(',')].join('|');
    let g = gruppi.get(chiave);
    if (!g) { g = { chiave, account: a, risorse, asin: [], postPerAsin: new Map() }; gruppi.set(chiave, g); }
    const asin = r.asin.trim().toUpperCase();
    if (!g.postPerAsin.has(asin)) { g.postPerAsin.set(asin, []); g.asin.push(asin); }
    g.postPerAsin.get(asin)!.push(r.postId);
  }
  return [...gruppi.values()];
}

export function blocchi<T>(v: T[], n = MAX_ASIN_PER_GETITEMS): T[][] {
  const out: T[][] = []; for (let i = 0; i < v.length; i += n) out.push(v.slice(i, i + n)); return out;
}

/** Estrae il prezzo come oggi in fetchAmazonPrice (offersV2.listings[0].price.money.amount); numeri dell'API, nessun testo. */
function prezzoDi(item: any): number | null {
  const listings = item?.offersV2?.listings ?? item?.OffersV2?.Listings;
  const v = listings?.[0]?.price?.money?.amount ?? listings?.[0]?.Price?.Money?.Amount;
  const n = v != null ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Esegue i gruppi e restituisce un esito per OGNI post richiesto (anche quando la chiamata fallisce). */
export async function controllaPrezzi(richieste: RichiestaPrezzo[], chiama: ChiamaGetItems): Promise<Map<string, EsitoPrezzo>> {
  const esiti = new Map<string, EsitoPrezzo>();
  const segna = (g: Gruppo, asin: string, prezzo: number | null, stato: StatoPrezzo) => {
    for (const postId of g.postPerAsin.get(asin) ?? []) esiti.set(postId, { postId, asin, prezzo, stato });
  };
  for (const g of raggruppa(richieste)) {
    for (const parte of blocchi(g.asin)) {
      let r: { status: number; corpo?: any };
      try { r = await chiama(g, parte); } catch { for (const a of parte) segna(g, a, null, 'errore'); continue; }
      if (r.status === 429) { for (const a of parte) segna(g, a, null, 'limite'); continue; }
      if (r.status < 200 || r.status >= 300 || !r.corpo) { for (const a of parte) segna(g, a, null, 'errore'); continue; }
      const items: any[] = r.corpo?.itemsResult?.items ?? r.corpo?.ItemsResult?.Items ?? [];
      const errori: any[] = r.corpo?.errors ?? r.corpo?.Errors ?? [];
      const visti = new Set<string>();
      for (const it of items) {
        const asin = String(it?.asin ?? it?.ASIN ?? '').toUpperCase();
        if (!g.postPerAsin.has(asin)) continue;               // mai attribuire un articolo non richiesto in questo gruppo
        visti.add(asin);
        const p = prezzoDi(it);
        segna(g, asin, p, p == null ? 'senza-prezzo' : 'ok');
      }
      for (const a of parte) {
        if (visti.has(a)) continue;
        const err = errori.find(e => String(e?.message ?? e?.Message ?? '').toUpperCase().includes(a));
        const codice = String(err?.code ?? err?.Code ?? '');
        segna(g, a, null, /ItemNotAccessible/i.test(codice) ? 'non-accessibile' : 'non-restituito');
      }
    }
  }
  return esiti;
}
