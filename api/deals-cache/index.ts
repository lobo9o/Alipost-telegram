import type { VercelRequest, VercelResponse } from '@vercel/node';
import { withErrorHandler, requireUserId, getUserId, isAuthorizedJob } from '../_utils.js';
import { getToken, runAmazonSearch, runBrandKeywordsSearch, DEFAULT_BRAND_KEYWORDS, MARKETPLACE_DOMAINS, MARKETPLACE_CURRENCY } from '../_amazonSearch.js';
import sql from '../../lib/db.js';
import { resolveAmazonCreds, searchLinkTag, hasUnexpectedEnvTag } from '../../lib/amazonCreds.js';
import { conCanaleConfigurato } from '../../lib/canaliConfigurati.js';

// Aggiornamento pianificato: timer interno del server oppure CRON_SECRET (confronto a tempo costante).
// Una chiamata interna per conto di un utente (x-internal-user-id) resta un aggiornamento del suo profilo.
function isCronRequest(req: VercelRequest): boolean {
  return isAuthorizedJob(req) && !req.headers['x-internal-user-id'];
}

export default withErrorHandler(async (req: VercelRequest, res: VercelResponse) => {
  // GET: restituisce la cache deals dell'utente
  if (req.method === 'GET') {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const q = req.query as Record<string, string>;
    const platform     = q.platform || 'amazon';
    const minDiscount  = parseInt(q.minDiscount ?? '0') || 0;
    const maxDiscount  = parseInt(q.maxDiscount ?? '0') || 0;
    const minRating    = parseFloat(q.minRating ?? '0') || 0;
    const minReviews   = parseInt(q.minReviews ?? '0') || 0;
    const merchantFilter = q.merchantFilter || 'all';
    const searchIdxRaw = (q.searchIndexes ?? '').trim();
    const searchIdxs   = searchIdxRaw ? searchIdxRaw.split(',').map(s => s.trim()).filter(Boolean) : [];

    let rows = await sql`
      SELECT product_id AS "productId", title, image,
             original_price::float AS "originalPrice",
             discounted_price::float AS "discountedPrice",
             discount_percent AS "discountPercent",
             currency, category, search_index AS "searchIndex",
             url, affiliate_url AS "affiliateUrl",
             COALESCE(rating, 0)::float AS "reviewRating",
             COALESCE(review_count, 0) AS "reviewCount",
             COALESCE(brand_keyword, '') AS "brandKeyword",
             found_at AS "foundAt"
      FROM deals_cache
      WHERE user_id = ${userId} AND platform = ${platform}
        AND COALESCE(discount_percent, 0) >= 0   -- prodotti esclusi dopo una scadenza confermata (sconto -1): non più in offerta
        AND (${minDiscount} = 0 OR discount_percent >= ${minDiscount})
        AND (${maxDiscount} = 0 OR discount_percent <= ${maxDiscount})
        AND (${minRating} = 0 OR rating >= ${minRating})
        AND (${minReviews} = 0 OR review_count >= ${minReviews})
      ORDER BY discount_percent DESC
      LIMIT 800
    `;

    // Filtro categorie lato applicazione (search_index)
    if (searchIdxs.length > 0) {
      rows = rows.filter((r: any) => !r.searchIndex || searchIdxs.includes(r.searchIndex));
    }

    // Timestamp dell'ultimo aggiornamento
    const [lastRow] = await sql`
      SELECT MAX(found_at) AS last_found FROM deals_cache
      WHERE user_id = ${userId} AND platform = ${platform}
    `;

    // Non mostrare offerte salvate con il tag di sistema (.env) se per questo profilo non è previsto:
    // aggiungerle dalla pagina pubblicherebbe link con il tag sbagliato. Il prossimo refresh
    // (ogni 4 h) le riscrive con il tag corretto; la tabella non viene toccata qui.
    if (platform === 'amazon' && rows.length) {
      const [sRow] = await sql`SELECT data FROM settings WHERE user_id = ${userId}`.catch(() => [] as any[]);
      const pCfg = sRow?.data ? (typeof sRow.data === 'string' ? JSON.parse(sRow.data) : sRow.data) : {};
      const { creds, masterCfg } = await resolveAmazonCreds(userId, pCfg);
      const before = rows.length;
      rows = rows.filter((r: any) => !hasUnexpectedEnvTag(String(r.affiliateUrl || r.url || ''), userId, pCfg, masterCfg, creds)) as typeof rows;
      if (rows.length < before) console.log(`[deals-cache] GET ${userId}: ${before - rows.length} offerte nascoste (tag di sistema non previsto per il profilo)`);
    }

    res.json({
      products: rows.map((r: any) => ({ ...r, platform, rating: '' })),
      total: rows.length,
      refreshedAt: lastRow?.last_found ?? null,
    });
    return;
  }

  // POST: avvia refresh della cache (da UI con auth utente, o da cron con secret)
  if (req.method === 'POST') {
    const cronMode = isCronRequest(req);
    if (!cronMode) {
      const userId = requireUserId(req, res);
      if (!userId) return;
      // Avvia refresh in background per questo utente (se non ce n'è già uno in corso)
      if (isRefreshInProgress(userId)) {
        res.json({ ok: true, alreadyRunning: true, message: 'Aggiornamento già in corso' });
        return;
      }
      refreshUserCache(userId).catch(e => console.error('[deals-cache] refresh error:', e));
      res.json({ ok: true, message: 'Aggiornamento avviato in background' });
      return;
    }

    // Modalità cron: aggiorna la cache Amazon dei profili con "Pubblica Amazon auto" attivo
    // (fire-and-forget). refreshUserCache cerca solo su Amazon: i profili con solo
    // "Pubblica AliExpress auto" non vanno inclusi. La ricerca AliExpress automatica
    // avviene altrove (autopost/publish.ts, a coda vuota) e rispetta già il suo interruttore.
    const amazonAutoUsers = await sql`
      SELECT user_id FROM settings
      WHERE (data->>'dealSearch')::jsonb->>'autoPublishAmazon' = 'true'
    `;
    // Utenti bloccati dall'admin: nessuna ricerca automatica per nessuno dei loro profili.
    // Stessa regola del ciclo di pubblicazione (autopost/publish.ts, blockedRoots):
    // conta il flag `blocked` sul profilo master (user_id senza ':').
    const rootRows = await sql`SELECT user_id, data FROM settings WHERE user_id NOT LIKE ${'%:%'}`;
    const blockedRoots = new Set<string>(
      (rootRows as any[])
        .filter((r: any) => {
          const c = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data ?? {});
          return !!c.blocked;
        })
        .map((r: any) => String(r.user_id)),
    );
    const activeUsers = (amazonAutoUsers as any[]).filter((u: any) => !blockedRoots.has(String(u.user_id).split(':')[0]));
    const skippedBlocked = amazonAutoUsers.length - activeUsers.length;
    if (skippedBlocked) console.log(`[deals-cache] cron: ${skippedBlocked} profili esclusi (utente bloccato dall'admin)`);
    console.log(`[deals-cache] cron refresh avviato per ${activeUsers.length} utenti`);
    // Profili dello stesso utente principale (stesso account Amazon) in SEQUENZA: prima partivano tutti insieme
    // (es. 30/11 17:00: principale e canale in parallelo → 88 risposte 429). Utenti diversi restano in parallelo.
    const perRadice = new Map<string, string[]>();
    for (const u of activeUsers) { const id = String(u.user_id); const r = id.split(':')[0]; perRadice.set(r, [...(perRadice.get(r) ?? []), id]); }
    for (const [radice, profili] of perRadice) {
      (async () => {
        for (const id of profili) {
          await refreshUserCache(id).catch((e: any) => console.error(`[deals-cache] cron error userId=${id}:`, e.message));
        }
      })().catch(() => {});
      console.log(`[deals-cache] cron: ${profili.length} profili di ${radice} in sequenza`);
    }
    res.json({ ok: true, started: activeUsers.length });
    return;
  }

  // DELETE: svuota cache
  if (req.method === 'DELETE') {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const { platform = 'amazon' } = req.query as Record<string, string>;
    const result = await sql`DELETE FROM deals_cache WHERE user_id = ${userId} AND platform = ${platform}`;
    res.json({ ok: true, deleted: (result as any).count ?? 0 });
    return;
  }

  res.status(405).json({ error: 'Method not allowed' });
});

// ── Un solo aggiornamento della cache alla volta per profilo ─────────────────
// Il bot gira in un solo processo (pm2 instances: 1): una mappa in memoria basta.
// Evita che timer ogni 4 h e pulsante "Aggiorna" (o due pressioni) cerchino insieme
// per lo stesso profilo, raddoppiando le chiamate e i 429. Profili diversi restano in
// parallelo come prima. Dopo 30 minuti un aggiornamento bloccato non impedisce più il successivo
// (un aggiornamento normale dura molto meno).
export const REFRESH_LOCK_STALE_MS = 30 * 60_000;
const refreshInProgress = new Map<string, number>(); // profilo → istante di avvio

export function isRefreshInProgress(userId: string): boolean {
  const started = refreshInProgress.get(userId);
  return started !== undefined && Date.now() - started < REFRESH_LOCK_STALE_MS;
}

async function refreshUserCache(userId: string): Promise<void> {
  if (isRefreshInProgress(userId)) {
    console.log(`[deals-cache] refresh saltato userId=${userId}: aggiornamento già in corso`);
    return;
  }
  const startedAt = Date.now();
  refreshInProgress.set(userId, startedAt);
  try {
    await refreshUserCacheUnlocked(userId);
  } finally {
    // Libera solo il proprio lock (un aggiornamento scaduto non cancella quello successivo)
    if (refreshInProgress.get(userId) === startedAt) refreshInProgress.delete(userId);
  }
}

async function refreshUserCacheUnlocked(userId: string): Promise<void> {
  const [settingsRow] = await sql`SELECT data FROM settings WHERE user_id = ${userId}`;
  if (!settingsRow) return;
  const cfg = (typeof settingsRow.data === 'string' ? JSON.parse(settingsRow.data) : settingsRow.data) as Record<string, any>;

  // Credenziali: master del profilo, altrimenti .env (lib/amazonCreds).
  // apiTag = partnerTag delle richieste (stessa fonte delle credenziali);
  // affiliateTag = tag dei link: profilo, poi master, .env solo con credenziali .env.
  const { creds, masterCfg } = await resolveAmazonCreds(userId, cfg);
  const credentialId     = creds?.credentialId     ?? '';
  const credentialSecret = creds?.credentialSecret ?? '';
  const apiTag           = creds?.apiPartnerTag    ?? '';
  const affiliateTag     = searchLinkTag(userId, cfg, masterCfg, creds);
  const version          = creds?.version ?? '2.2';
  const marketplaceCode   = creds?.marketplaceCode ?? 'IT';
  const marketplaceDomain = MARKETPLACE_DOMAINS[marketplaceCode] ?? 'www.amazon.it';
  const currency          = MARKETPLACE_CURRENCY[marketplaceCode] ?? 'EUR';

  if (!credentialId || !credentialSecret || !affiliateTag || !apiTag) {
    console.log(`[deals-cache] refresh saltato userId=${userId}: credenziali Amazon mancanti`);
    return;
  }

  const ds = cfg.dealSearch?.amazon ?? {};
  const searchIndexesRaw = (ds.searchIndexes ?? '').trim();
  const searchIndexes    = searchIndexesRaw ? searchIndexesRaw.split(',').map((s: string) => s.trim()).filter(Boolean) : [];
  const brandKwRaw           = (ds.brandKeywords ?? '').trim();
  const userHasCustomBrandKw = brandKwRaw.length > 0;
  const brandKeywords        = userHasCustomBrandKw
    ? brandKwRaw.split(',').map((s: string) => s.trim()).filter(Boolean)
    : DEFAULT_BRAND_KEYWORDS;
  const merchantFilter   = ds.merchantFilter || 'all';
  const minRating        = ds.minRating || 0;

  console.log(`[deals-cache] refresh userId=${userId} searchIndexes=${searchIndexes.join(',') || 'default'} brandKeywords=${brandKeywords.length}`);

  const token = await getToken(credentialId, credentialSecret, version);

  // 1. Ricerca per categorie (3 blocchi di pagine)
  const allProducts: any[] = [];
  const seenAsins = new Set<string>();

  for (let block = 1; block <= 3; block++) {
    const { products, anyPageHadResults } = await runAmazonSearch(
      token, marketplaceDomain, currency, affiliateTag, {
        keywords: ds.keywords?.trim() || '',
        minDiscount: ds.minDiscount || 0,
        maxDiscount: ds.maxDiscount || 0,
        minPrice: ds.minPrice || 0,
        maxPrice: ds.maxPrice || 0,
        sortBy: ds.sort || 'Featured',
        searchIndexes,
        pageBlock: block,
        includeGoldbox: block === 1,
        merchant: merchantFilter !== 'all' ? merchantFilter : undefined,
        minRating: minRating > 0 ? minRating : undefined,
      },
      apiTag,
    );
    for (const p of products) {
      if (!seenAsins.has(p.productId)) { seenAsins.add(p.productId); allProducts.push(p); }
    }
    if (!anyPageHadResults) break;
    if (block < 3) await new Promise(r => setTimeout(r, 3000));
  }

  // 2. Ricerca per brand keyword
  // Con categorie specificate + brand default: skip (200 kw × N cat = troppe chiamate)
  // Con categorie specificate + brand personalizzati: cerca in ogni categoria selezionata
  const skipBrandSearch = searchIndexes.length > 0 && !userHasCustomBrandKw;
  if (skipBrandSearch) {
    console.log(`[deals-cache] brand keyword skip (categorie specifiche senza brand personalizzati)`);
  } else if (brandKeywords.length > 0) {
    const brandProducts = await runBrandKeywordsSearch(
      token, marketplaceDomain, currency, affiliateTag, brandKeywords,
      {
        merchant: merchantFilter !== 'all' ? merchantFilter : undefined,
        minRating: minRating > 0 ? minRating : undefined,
        searchIndexes: searchIndexes.length > 0 ? searchIndexes : undefined,
      },
      apiTag,
    );
    for (const p of brandProducts) {
      if (!seenAsins.has(p.productId)) { seenAsins.add(p.productId); allProducts.push(p); }
    }
  }

  // Nota: Creators API non supporta customerReviews — le stelle vengono scaricate
  // dalla pagina prodotto in autopost/publish.ts al momento della pubblicazione

  // Upsert tutto in deals_cache — solo se il profilo esiste ancora (eliminato durante l'aggiornamento → nulla viene ricreato)
  const salvati = await conCanaleConfigurato(sql, userId, null, async tx => { for (const p of allProducts) {
    await tx`
      INSERT INTO deals_cache (id, user_id, platform, product_id, title, image,
        original_price, discounted_price, discount_percent, currency, category,
        search_index, url, affiliate_url, rating, review_count, brand_keyword, found_at)
      VALUES (
        gen_random_uuid(), ${userId}, 'amazon', ${p.productId}, ${p.title}, ${p.image},
        ${p.originalPrice}, ${p.discountedPrice}, ${p.discountPercent}, ${p.currency},
        ${p.category}, ${p.searchIndex ?? ''}, ${p.url}, ${p.affiliateUrl},
        ${p.reviewRating ?? 0}, ${p.reviewCount ?? 0}, ${p.brandKeyword ?? ''}, now()
      )
      ON CONFLICT (user_id, platform, product_id) DO UPDATE SET
        title = EXCLUDED.title, image = EXCLUDED.image,
        original_price = EXCLUDED.original_price, discounted_price = EXCLUDED.discounted_price,
        discount_percent = EXCLUDED.discount_percent, category = EXCLUDED.category,
        url = EXCLUDED.url, affiliate_url = EXCLUDED.affiliate_url,
        rating = EXCLUDED.rating, review_count = EXCLUDED.review_count,
        brand_keyword = EXCLUDED.brand_keyword, found_at = now()
    `;
  } return true; });
  if (salvati === null) { console.log(`[deals-cache] ${userId}: profilo eliminato durante l'aggiornamento, cache non salvata`); return; }

  // Rimuovi prodotti vecchi (trovati più di 48h fa e non aggiornati ora)
  await sql`
    DELETE FROM deals_cache
    WHERE user_id = ${userId} AND platform = 'amazon'
      AND found_at < now() - INTERVAL '48 hours'
  `;

  console.log(`[deals-cache] refresh completato userId=${userId}: ${allProducts.length} prodotti salvati`);
}

export { refreshUserCache };
