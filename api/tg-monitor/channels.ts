import { withErrorHandler, requireUserId } from '../_utils.js';
import sql from '../../lib/db.js';
import { verificaCanale, rifiuta } from '../../lib/proprietaCanali.js';

export default withErrorHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const baseUserId = userId.includes(':') ? userId.split(':')[0] : userId;

  // ── GET: lista canali ────────────────────────────────────────
  if (req.method === 'GET') {
    await sql`ALTER TABLE tg_monitor_channels ADD COLUMN IF NOT EXISTS auto_publish BOOLEAN NOT NULL DEFAULT false`.catch(() => {});
    await sql`ALTER TABLE tg_monitor_channels ADD COLUMN IF NOT EXISTS dest_channel TEXT`.catch(() => {});
    await sql`ALTER TABLE tg_monitor_channels ADD COLUMN IF NOT EXISTS force_errore BOOLEAN NOT NULL DEFAULT false`.catch(() => {});
    await sql`ALTER TABLE tg_monitor_channels ADD COLUMN IF NOT EXISTS platform_filter TEXT NOT NULL DEFAULT 'all'`.catch(() => {});
    const rows = await sql<{ id: string; channel: string; active: boolean; auto_publish: boolean; dest_channel: string | null; force_errore: boolean; platform_filter: string }[]>`
      SELECT id, channel, active, auto_publish, dest_channel,
             COALESCE(force_errore, false) AS force_errore,
             COALESCE(platform_filter, 'all') AS platform_filter
      FROM tg_monitor_channels
      WHERE user_id = ${userId} ORDER BY created_at ASC
    `;
    return res.json(rows);
  }

  // ── PATCH: aggiorna impostazioni canale ──────────────────────
  if (req.method === 'PATCH') {
    const id = req.query.id as string;
    if (!id) return res.status(400).json({ error: 'ID mancante' });
    const { auto_publish, active, dest_channel, force_errore, platform_filter } = req.body ?? {};

    if (typeof dest_channel !== 'undefined') {
      const val = dest_channel === '' || dest_channel === null ? null : String(dest_channel);
      if (val) { const esito = await verificaCanale(sql, userId, val); if (esito !== 'consentito') { rifiuta(res, esito); return; } }
      await sql`UPDATE tg_monitor_channels SET dest_channel = ${val} WHERE id = ${id} AND user_id = ${userId}`;
    }
    if (typeof force_errore === 'boolean') {
      await sql`UPDATE tg_monitor_channels SET force_errore = ${force_errore} WHERE id = ${id} AND user_id = ${userId}`;
    }
    if (platform_filter && ['all', 'amazon', 'aliexpress'].includes(platform_filter)) {
      await sql`UPDATE tg_monitor_channels SET platform_filter = ${platform_filter} WHERE id = ${id} AND user_id = ${userId}`;
    }
    if (typeof active === 'boolean' && typeof auto_publish === 'boolean') {
      await sql`UPDATE tg_monitor_channels SET active = ${active}, auto_publish = ${auto_publish} WHERE id = ${id} AND user_id = ${userId}`;
    } else if (typeof active === 'boolean') {
      await sql`UPDATE tg_monitor_channels SET active = ${active} WHERE id = ${id} AND user_id = ${userId}`;
    } else if (typeof auto_publish === 'boolean') {
      await sql`UPDATE tg_monitor_channels SET auto_publish = ${auto_publish} WHERE id = ${id} AND user_id = ${userId}`;
    } else if (typeof dest_channel === 'undefined' && typeof force_errore === 'undefined' && typeof platform_filter === 'undefined') {
      return res.status(400).json({ error: 'Nessun campo valido da aggiornare' });
    }

    const { reloadUser } = await import('./worker.js');
    reloadUser(baseUserId);

    return res.json({ ok: true });
  }

  // ── POST: aggiungi canale ────────────────────────────────────
  if (req.method === 'POST') {
    const { channel } = req.body ?? {};
    if (!channel || typeof channel !== 'string') {
      return res.status(400).json({ error: 'Campo "channel" mancante' });
    }

    const normalized = channel.trim().replace(/^https?:\/\/t\.me\//, '@').replace(/^t\.me\//, '@');
    // profilo di un canale eliminato dal pannello: nessuna associazione né profilo ricreati
    if (userId !== baseUserId) {
      const { canaleBloccatoDaEliminazione } = await import('../../lib/canaliConfigurati.js');
      const bloccato = await canaleBloccatoDaEliminazione(sql, userId);
      if (bloccato) return res.status(409).json({ error: `Il canale ${bloccato} è stato eliminato dal pannello di amministrazione` });
    }

    const [row] = await sql<{ id: string }[]>`
      INSERT INTO tg_monitor_channels (id, user_id, channel)
      VALUES (${crypto.randomUUID()}, ${userId}, ${normalized})
      ON CONFLICT (user_id, channel) DO UPDATE SET active = true
      RETURNING id
    `;

    // Profilo secondario: crea riga settings con attivo=true se non esiste
    // Necessario perché publish.ts itera solo i profili con riga in settings
    if (userId !== baseUserId) {
      const [baseCfg] = await sql<{ data: unknown }[]>`SELECT data FROM settings WHERE user_id = ${baseUserId}`.catch(() => []);
      const baseData = baseCfg?.data as Record<string, any> ?? {};
      await sql.begin(async (tx: any) => {
        await tx`SELECT pg_advisory_xact_lock_shared(hashtext(${'postdealbot:canali:' + baseUserId}))`;
        await tx`INSERT INTO settings (user_id, data) VALUES (${userId}, ${tx.json({ attivo: baseData.attivo ?? true })}) ON CONFLICT (user_id) DO NOTHING`;
      }).catch(() => {});
    }

    const { reloadUser } = await import('./worker.js');
    reloadUser(baseUserId);

    return res.json({ ok: true, id: row.id });
  }

  // ── DELETE: rimuovi canale ───────────────────────────────────
  if (req.method === 'DELETE') {
    const id = req.query.id as string;
    if (!id) return res.status(400).json({ error: 'ID mancante' });

    await sql`DELETE FROM tg_monitor_channels WHERE id = ${id} AND user_id = ${userId}`;

    const { reloadUser } = await import('./worker.js');
    reloadUser(baseUserId);

    return res.json({ ok: true });
  }

  res.status(405).json({ error: 'Method not allowed' });
});
