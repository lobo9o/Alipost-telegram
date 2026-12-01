import type { VercelRequest, VercelResponse } from '@vercel/node';
import sql from '../../lib/db.js';
import { verificaCanale, rifiuta } from '../../lib/proprietaCanali.js';
import { withErrorHandler, allowMethods, requireUserId, isInternalRequest } from '../_utils.js';
import { conCanaleConfigurato, generazioneValida, lavoroAncoraValido } from '../../lib/canaliConfigurati.js';
import { checkAndMarkHistoricalLow } from '../_historicalLow.js';
import { checkPostPrice } from '../_priceCheck.js';
import { conPriorita } from '../../lib/amazonContesto.js';
import { resolveAmazonCreds } from '../../lib/amazonCreds.js';

async function ensureColumns() {
  await sql`ALTER TABLE autopost_queue ADD COLUMN IF NOT EXISTS silenzioso boolean`.catch(() => {});
  await sql`ALTER TABLE autopost_queue ADD COLUMN IF NOT EXISTS immediate boolean DEFAULT false`.catch(() => {});
  await sql`ALTER TABLE autopost_queue ADD COLUMN IF NOT EXISTS dest_channel TEXT`.catch(() => {});
}

let migrationDone = false;

export default withErrorHandler(async (req: VercelRequest, res: VercelResponse) => {
  if (!allowMethods(['GET', 'POST', 'DELETE'], req, res)) return;
  const userId = requireUserId(req, res);
  if (!userId) return;

  if (!migrationDone) {
    await ensureColumns();
    migrationDone = true;
  }

  // DELETE all — clear entire queue for this user
  if (req.method === 'DELETE') {
    const result = await sql`DELETE FROM autopost_queue WHERE user_id = ${userId}`;
    console.log('[autopost] clearAll userId:', userId, 'deleted:', (result as any).count ?? '?');
    res.json({ ok: true });
    return;
  }

  if (req.method === 'GET') {
    const rows = await sql`
      SELECT id, posts, status, scheduled, silenzioso, dest_channel AS "destChannel", created_at AS "createdAt"
      FROM autopost_queue WHERE user_id = ${userId} AND (auto IS NULL OR auto = false) AND (immediate IS NULL OR immediate = false) ORDER BY created_at ASC
    `;
    // Handle legacy rows where posts was stored as JSON string instead of JSONB array
    // Strip generatedImage from GET response — kept client-side only (too heavy for polling)
    const parsed = rows.map((r: any) => {
      const posts = typeof r.posts === 'string' ? JSON.parse(r.posts) : r.posts;
      const postsStripped = Array.isArray(posts)
        ? posts.map(({ generatedImage: _g, ...p }: any) => p)
        : posts;
      return {
        ...r,
        posts: postsStripped,
        tipo: Array.isArray(posts) && posts.length > 1 ? 'multi' : 'single',
        sched: r.scheduled ?? 'Auto',
        sel: false,
        silenzioso: r.silenzioso ?? undefined,
      };
    });
    res.json(parsed);
    return;
  }

  const { id, posts = [], status = 'draft', scheduled = null, silenzioso = null, immediate = false, destChannel = null } = req.body ?? {};
  if (!id) { res.status(400).json({ error: 'id required' }); return; }
  if (destChannel && !isInternalRequest(req)) {
    const esito = await verificaCanale(sql, userId, String(destChannel));
  if (esito !== 'consentito') { rifiuta(res, esito); return; }
  }
  const postsForDb = posts as any[];

  // Verifica prezzo prima di accodare (solo post Amazon singoli — AliExpress non controllato).
  // Skip se:
  //   - immediate=true (tg-monitor real-time, prezzo coupon diverso dall'API)
  //   - discountedPrice<=0 (prezzo sconosciuto, l'utente lo imposterà manualmente)
  //   - coupon/checkout presenti (prezzo visualizzato < prezzo API per definizione)
  const firstPost = postsForDb[0];
  const hasCouponPrice = !!(firstPost?.coupon || firstPost?.boxcoupon || firstPost?.checkout);
  const hasPriceZero  = !firstPost?.discountedPrice || Number(firstPost.discountedPrice) <= 0;
  if (postsForDb.length === 1 && firstPost?.platform !== 'aliexpress' && firstPost?.productId && !immediate && !hasCouponPrice && !hasPriceZero) {
    const [cfgRow] = await sql`SELECT data FROM settings WHERE user_id = ${userId}`.catch(() => [null]);
    const cfg = typeof cfgRow?.data === 'string' ? JSON.parse(cfgRow.data) : (cfgRow?.data ?? {});
    const { creds: amazonCreds } = await resolveAmazonCreds(userId, cfg).catch(() => ({ creds: null as any }));   // errore → nessuna richiesta (mai altre credenziali)
    const priceCheck = await conPriorita('manuale', () => checkPostPrice(firstPost, cfg, amazonCreds)).catch(() => ({ valid: true as const }));
    if (!priceCheck.valid) {
      res.status(422).json({ error: `Offerta scaduta: ${priceCheck.reason}` });
      return;
    }
  }

  // Salviamo generatedImage nel DB — serve al cron per pubblicare con overlay
  // Viene strippato solo dalla risposta GET per non appesantire il polling
  await checkAndMarkHistoricalLow(userId, postsForDb);
  // Lavoro partito prima di un'eliminazione (anche se il canale è stato riaggiunto): bozza rifiutata
  if (!(await lavoroAncoraValido(sql, req.headers['x-generazione-canale'] as string | undefined))) { res.status(409).json({ error: 'Canale eliminato durante l\'elaborazione' }); return; }
  // stessa bozza già pubblicata (e quindi tolta dalla coda) prima di un nuovo tentativo con lo stesso id: non si ripubblica
  const idPost = (Array.isArray(posts) ? posts : []).map((p: any) => String(p?.id ?? '')).filter(Boolean);
  if (idPost.length) {
    const radice = userId.split(':')[0];
    const [giaPub] = await sql`SELECT id FROM published_posts WHERE id = ANY(${idPost}) AND (user_id = ${radice} OR user_id LIKE ${radice + ':%'}) LIMIT 1`;
    if (giaPub) { res.status(200).json({ id, giaPubblicata: true }); return; }
  }
  // Solo se il canale di destinazione è ancora configurato (stesso lock dell'eliminazione dal pannello)
  const inserite = await conCanaleConfigurato(sql, userId, destChannel ?? null, tx => tx`
    INSERT INTO autopost_queue (id, user_id, posts, status, scheduled, silenzioso, immediate, dest_channel)
    VALUES (${id}, ${userId}, ${tx.json(postsForDb)}, ${status}, ${scheduled}, ${silenzioso}, ${immediate}, ${destChannel})
    ON CONFLICT (id) DO NOTHING
    RETURNING id, posts, status, scheduled, silenzioso, created_at AS "createdAt"
  `);
  if (inserite === null) { res.status(409).json({ error: 'Canale non più configurato' }); return; }
  let [row] = inserite as any[];
  if (!row) {
    // stesso id già inserito (nuovo tentativo dopo una risposta persa): idempotente se è dello stesso profilo
    [row] = await sql`SELECT id, posts, status, scheduled, silenzioso, created_at AS "createdAt" FROM autopost_queue WHERE id = ${id} AND user_id = ${userId}`;
    if (!row) { res.status(409).json({ error: 'Id già usato' }); return; }
    res.status(200).json({ ...row, giaPresente: true }); return;
  }
  res.status(201).json(row);
});
