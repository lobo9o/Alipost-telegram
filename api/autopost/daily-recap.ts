import sql from '../../lib/db.js';
import { conCanaleConfigurato } from '../../lib/canaliConfigurati.js';
import { isAuthorizedJob, requireUserId } from '../_utils.js';
import { internalHeaders } from '../../lib/internalAuth.js';

// Tiene traccia dei riepiloghi già pubblicati oggi per evitare doppioni (in-memory, reset al restart)
const sentToday = new Map<string, string>(); // key: "userId:channel" → value: "YYYY-MM-DD"

// Usa sempre il fuso Europe/Rome (ora italiana) indipendentemente dal server
function todayStr() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
}

function currentHHMM() {
  return new Date().toLocaleTimeString('it-IT', {
    timeZone: 'Europe/Rome',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).slice(0, 5); // "HH:MM"
}

export async function runDailyRecapCheck(serverPort: number) {
  const hhmm = currentHHMM();

  // Carica tutti i profili con impostazioni (inclusi profili secondari come "54225500:@canale")
  const settingRows = await sql<{ user_id: string; data: any }[]>`
    SELECT user_id, data FROM settings WHERE user_id NOT LIKE '%_dev'
  `.catch(() => [] as { user_id: string; data: any }[]);

  for (const row of settingRows) {
    const userId = row.user_id;
    const cfg = row.data?.dailyRecap?.['default'] as { enabled?: boolean; time?: string; title?: string } | undefined;

    if (!cfg?.enabled || cfg.time !== hhmm) continue;

    const sentKey = userId;
    if (sentToday.get(sentKey) === todayStr()) continue;

    sentToday.set(sentKey, todayStr());

    try {
      await publishRecap(userId, cfg.title ?? 'I MIGLIORI POST DELLA GIORNATA', serverPort);
      console.log(`[daily-recap] pubblicato riepilogo per ${userId}`);
    } catch (e: any) {
      console.error(`[daily-recap] errore per ${userId}:`, e?.message ?? e);
      sentToday.delete(sentKey);
    }
  }
}

async function publishRecap(userId: string, title: string, serverPort: number) {
  // Ricava il dest_channel dal profilo: per profili secondari (es. "54225500:@canale")
  // il canale di pubblicazione viene letto dalle impostazioni
  const [settingRow] = await sql<{ data: any }[]>`
    SELECT data FROM settings WHERE user_id = ${userId}
  `.catch(() => []);
  const channels: string[] = settingRow?.data?.channels ?? [];
  const destChannel: string | null = channels[0] ?? null;

  // Top 6 post singoli della giornata per questo profilo, ordinati per sconto
  const posts = await sql<any[]>`
    SELECT id, platform, source_url, product_id, title, image,
           original_price, discounted_price, discount_percent,
           custom_text, layout_id, is_historical_low, emoji
    FROM published_posts
    WHERE user_id = ${userId}
      AND is_multi = false
      AND COALESCE(terminata, false) = false
      AND published_at >= now() - interval '24 hours'
    ORDER BY discount_percent DESC
    LIMIT 6
  `;

  if (posts.length < 2) {
    console.log(`[daily-recap] ${userId} canale=${destChannel}: solo ${posts.length} post, riepilogo saltato`);
    return;
  }

  // Carica layout multi-prodotto (la tastiera viene presa da keyboard_id del layout in publish.ts)
  const [layoutRow] = await sql<{ id: string; body: string }[]>`
    SELECT id, body FROM layouts
    WHERE user_id = ${userId} AND tipo = 'multi'
    ORDER BY created_at DESC NULLS LAST LIMIT 1
  `.catch(() => []);

  // Carica template per generare l'immagine multi
  const [tplRow] = await sql<{ id: string }[]>`
    SELECT id FROM templates
    WHERE user_id = ${userId}
    ORDER BY updated_at DESC NULLS LAST LIMIT 1
  `.catch(() => []);

  const recapPosts = posts.map((p: any) => ({
    id:              p.id,
    platform:        p.platform ?? 'amazon',
    sourceUrl:       p.source_url ?? '',
    productId:       p.product_id ?? '',
    title:           p.title ?? '',
    image:           p.image ?? '',
    originalPrice:   Number(p.original_price ?? 0),
    discountedPrice: Number(p.discounted_price ?? 0),
    discountPercent: Number(p.discount_percent ?? 0),
    customText:      p.custom_text ?? '',
    isHistoricalLow: p.is_historical_low ?? false,
    templateId:      tplRow?.id ?? 'tpl1',
    layoutId:        layoutRow?.id ?? '',
    keyboardId:      '',  // lascia che publish.ts usi la tastiera del layout multi
    emoji:           p.emoji ?? '📦',
  }));

  const queueId = crypto.randomUUID();

  const accodato = await conCanaleConfigurato(sql, userId, destChannel, tx => tx`
    INSERT INTO autopost_queue (id, user_id, posts, status, auto, immediate, dest_channel, caption_prefix)
    VALUES (
      ${queueId}, ${userId}, ${JSON.stringify(recapPosts)},
      'draft', true, true,
      ${destChannel}, ${title}
    )
  `);
  if (accodato === null) { console.log(`[daily-recap] ${userId}: canale ${destChannel} non più configurato, riepilogo annullato`); return; }

  // Forza pubblicazione immediata
  await fetch(`http://localhost:${serverPort}/api/autopost/publish`, {
    method: 'GET',
    headers: internalHeaders(userId),
    redirect: 'error', // il token interno non deve mai seguire un redirect
  }).catch(() => {});
}

export default async function handler(req: any, res: any) {
  // Endpoint per trigger manuale (POST con userId opzionale nel body)
  const job = isAuthorizedJob(req);
  if (!job && req.method !== 'POST') return res.status(401).json({ error: 'unauthorized' });
  // Dall'esterno si può agire solo sul proprio account, mai su un userId scelto da chi chiama
  const userId = job ? (req.body?.userId ?? req.query?.userId) : requireUserId(req, res);
  if (!job && !userId) return;
  const serverPort = parseInt(process.env.PORT || '3000', 10);

  if (req.method === 'POST' && userId) {
    // Trigger manuale: pubblica subito indipendentemente dall'orario
    const [settingRow] = await sql<{ data: any }[]>`
      SELECT data FROM settings WHERE user_id = ${userId}
    `.catch(() => []);
    const cfg = settingRow?.data?.dailyRecap?.['default'];
    const title = cfg?.title ?? 'I MIGLIORI POST DELLA GIORNATA';

    try {
      await publishRecap(userId, title, serverPort);
      return res.json({ ok: true, message: 'Riepilogo inviato' });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message ?? 'Errore' });
    }
  }

  // GET: chiamato dal cron ogni minuto
  await runDailyRecapCheck(serverPort);
  res.json({ ok: true });
}
