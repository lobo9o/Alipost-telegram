import type { VercelRequest, VercelResponse } from '@vercel/node';
import sql from '../../lib/db.js';
import { verificaCanale, verificaMessaggio, rifiuta } from '../../lib/proprietaCanali.js';
import { isInternalRequest, withErrorHandler, allowMethods, requireUserId } from '../_utils.js';
import { provaBloccare, sblocca, chiaveMessaggio } from '../../lib/bloccoMessaggi.js';
import { iniziaInvio } from '../../lib/canaliConfigurati.js';
import { getProductEmoji } from '../_titleFormat.js';
import { applyCustomEmoji } from '../../lib/applyCustomEmoji.js';
import { esitoTelegram, chiusuraRegistrabile } from '../../lib/esitoTelegram.js';
import { generateTerminataImageServer } from '../_imageServer.js';
import { generateTemplateImageServer, parseTemplateCfg, keyboardForPublishedId } from '../autopost/publish.js';
import { wrapWithPostTap, type PostTapConfig } from '../../lib/postTap.js';

// Wrappa le emoji di testo in <tg-emoji> usando emoji_ids del DB, poi chiama applyCustomEmoji.
// Identico a quanto fa publish.ts nel path automatico (righe ~2268-2279).
async function wrapAndApplyEmoji(userId: string, chatId: string, messageId: number, htmlText: string): Promise<void> {
  const baseUserId = userId.includes(':') ? userId.split(':')[0] : userId;
  const emojiRows = await sql`
    SELECT emoji_char, custom_emoji_id FROM emoji_ids
    WHERE user_id = ${userId} OR user_id = ${baseUserId}
    ORDER BY (user_id = ${userId}) DESC
  `.catch(() => [] as any[]);
  let wrapped = htmlText;
  for (const { emoji_char, custom_emoji_id } of emojiRows as { emoji_char: string; custom_emoji_id: string }[]) {
    if (emoji_char && custom_emoji_id && wrapped.includes(emoji_char)) {
      wrapped = wrapped.split(emoji_char).join(`<tg-emoji emoji-id="${custom_emoji_id}">${emoji_char}</tg-emoji>`);
    }
  }
  applyCustomEmoji({ baseUserId, chatId, messageId, htmlText: wrapped, enabled: true }).catch(() => {});
}

async function generateMultiImageServer(
  imageUrls: string[],
  opts: {
    barEnabled?: boolean; barSrc?: string | null; barHeight?: number;
    priceEnabled?: boolean; prices?: string[]; priceBgColor?: string; priceTextColor?: string; priceHeight?: number; fontFamily?: string;
  } = {}
): Promise<string | null> {
  const validUrls = imageUrls.filter(u => u && String(u).startsWith('http'));
  const n = validUrls.length;
  if (n === 0) return null;
  try {
    const sharpMod = await import('sharp').catch(() => null) as any;
    if (!sharpMod) return null;
    const sharp = (sharpMod.default ?? sharpMod) as any;
    const cols = n <= 3 ? n : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const cellSize = Math.round(1024 / cols);
    const barH   = opts.barEnabled  ? Math.max(30, Math.min(150, Number(opts.barHeight  ?? 60))) : 0;
    const priceH = opts.priceEnabled ? Math.max(24, Math.min(64,  Number(opts.priceHeight ?? 36))) : 0;
    const canvasW = cellSize * cols;
    const canvasH = barH + (cellSize + priceH) * rows;
    const PAD = 4;
    const escXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const base = await sharp({ create: { width: canvasW, height: canvasH, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer();
    const composites: any[] = [];

    // Barra superiore (immagine caricata dall'utente)
    if (barH > 0 && opts.barSrc) {
      try {
        const b64 = opts.barSrc.includes(',') ? opts.barSrc.split(',')[1] : opts.barSrc;
        const barBuf = Buffer.from(b64, 'base64');
        const resizedBar = await sharp(barBuf).resize(canvasW, barH, { fit: 'fill' }).toBuffer();
        composites.push({ input: resizedBar, left: 0, top: 0 });
      } catch (e: any) { console.warn('[publish] errore rendering barSrc:', e.message); }
    }

    for (let i = 0; i < validUrls.length; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const itemsInRow = Math.min(cols, validUrls.length - row * cols);
      const rowOffsetX = Math.floor(((cols - itemsInRow) * cellSize) / 2);
      const cellX = rowOffsetX + col * cellSize;
      const cellY = barH + row * (cellSize + priceH);
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetch(validUrls[i], { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible)' } });
        clearTimeout(t);
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        const availW = cellSize - PAD * 2;
        const availH = cellSize - PAD * 2;
        const { data, info } = await sharp(buf).resize(availW, availH, { fit: 'inside' }).toBuffer({ resolveWithObject: true });
        composites.push({ input: data, left: cellX + PAD + Math.round((availW - info.width) / 2), top: cellY + PAD + Math.round((availH - info.height) / 2) });

        // Etichetta prezzo sotto la foto
        if (priceH > 0) {
          const priceText = opts.prices?.[i] ?? '';
          const priceBg  = opts.priceBgColor  ?? '#1a1a1a';
          const priceTxt = opts.priceTextColor ?? '#ffffff';
          const pfs = Math.round(Math.min(priceH * 0.9, cellSize * 0.10));
          const pFont = escXml(opts.fontFamily ?? 'Arial');
          const cellW = cellSize;
          const svgPrice = `<svg xmlns="http://www.w3.org/2000/svg" width="${cellW}" height="${priceH}">
            <rect width="${cellW}" height="${priceH}" fill="${escXml(priceBg)}"/>
            ${priceText ? `<text x="${cellW / 2}" y="${Math.round(priceH * 0.75)}" font-family="${pFont}" font-size="${pfs}px" font-weight="bold" fill="${escXml(priceTxt)}" text-anchor="middle">${escXml(priceText)}</text>` : ''}
          </svg>`;
          composites.push({ input: Buffer.from(svgPrice), left: cellX, top: cellY + cellSize });
        }
      } catch { /* skip */ }
    }
    const result = await sharp(base).composite(composites).jpeg({ quality: 88 }).toBuffer();
    return `data:image/jpeg;base64,${result.toString('base64')}`;
  } catch { return null; }
}

const MARKETPLACE_DOMAINS: Record<string, string> = {
  IT: 'www.amazon.it', US: 'www.amazon.com', DE: 'www.amazon.de',
  FR: 'www.amazon.fr', ES: 'www.amazon.es', UK: 'www.amazon.co.uk',
  JP: 'www.amazon.co.jp', CA: 'www.amazon.ca',
};

function esc(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Tronca HTML rispettando i tag aperti: chiude tutti i tag prima di tagliare
function safeCaption(html: string, maxLen: number): string {
  if (html.length <= maxLen) return html;
  const stack: string[] = [];
  const voidTags = new Set(['br', 'hr', 'img']);
  let i = 0, visLen = 0, out = '';
  while (i < html.length && visLen < maxLen) {
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      if (end === -1) break;
      const inner = html.slice(i + 1, end).trim();
      const isClose = inner.startsWith('/');
      const tagName = (isClose ? inner.slice(1) : inner.split(/[\s/]/)[0]).toLowerCase();
      if (isClose) {
        const idx = stack.lastIndexOf(tagName);
        if (idx !== -1) stack.splice(idx, 1);
      } else if (!voidTags.has(tagName) && !inner.endsWith('/')) {
        stack.push(tagName);
      }
      out += html.slice(i, end + 1);
      i = end + 1;
    } else {
      out += html[i];
      visLen++;
      i++;
    }
  }
  for (let j = stack.length - 1; j >= 0; j--) out += `</${stack[j]}>`;
  return out.trimEnd() + (html.length > maxLen ? '…' : '');
}

const ALI_CURRENCY_SYM: Record<string, string> = {
  IT: '€', DE: '€', FR: '€', ES: '€', NL: '€',
  US: '$', BR: 'R$', UK: '£', RU: '₽', PL: 'zł',
};

const COUNTRY_IT: Record<string, string> = {
  CN: 'Cina', FR: 'Francia', DE: 'Germania', IT: 'Italia', US: 'USA',
  GB: 'UK', ES: 'Spagna', JP: 'Giappone', KR: 'Corea del Sud',
  NL: 'Paesi Bassi', PL: 'Polonia', RU: 'Russia', BR: 'Brasile',
  TR: 'Turchia', AU: 'Australia', CA: 'Canada', IN: 'India',
  TH: 'Thailandia', VN: 'Vietnam', MY: 'Malaysia', SG: 'Singapore',
  ID: 'Indonesia', PH: 'Filippine', MX: 'Messico', UA: 'Ucraina',
  CZ: 'Rep. Ceca', HU: 'Ungheria', RO: 'Romania', SE: 'Svezia',
  NO: 'Norvegia', DK: 'Danimarca', FI: 'Finlandia', BE: 'Belgio',
  AT: 'Austria', CH: 'Svizzera', PT: 'Portogallo', GR: 'Grecia',
  SA: 'Arabia Saudita', AE: 'Emirati Arabi', IL: 'Israele', EG: 'Egitto',
  ZA: 'Sudafrica', NG: 'Nigeria', PK: 'Pakistan', BD: 'Bangladesh',
};

function codeToFlag(code?: string): string {
  if (!code || code.length !== 2) return '';
  return [...code.toUpperCase()].map(c => String.fromCodePoint(0x1F1E6 + c.charCodeAt(0) - 65)).join('');
}

function codeToCountryName(code?: string): string {
  if (!code) return '';
  const upper = code.toUpperCase();
  return COUNTRY_IT[upper] ?? upper;
}

function resolveDiscountRangeTag(jsonValue: string, percent: number): string {
  try {
    const ranges = JSON.parse(jsonValue) as Record<string, string>;
    for (const [range, text] of Object.entries(ranges)) {
      const parts = range.split('-');
      const min = Number(parts[0]);
      const max = Number(parts[1]);
      if (percent >= min && (max >= 100 ? percent <= max : percent < max)) {
        return text || '';
      }
    }
  } catch {}
  return '';
}

function buildMessage(contenuto: string, post: Record<string, any>, affiliateUrl: string, currency?: string, customTags: Record<string, string> = {}, terminataValue?: string): string {
  const now = new Date();
  const giorni = ['Domenica','Lunedì','Martedì','Mercoledì','Giovedì','Venerdì','Sabato'];
  const pad = (n: number) => n < 10 ? `0${n}` : String(n);
  const valuta = currency ?? (post.platform === 'aliexpress' ? '$' : '€');
  const discPrice = Number(post.discountedPrice).toFixed(2).replace('.', ',');
  const origPrice = Number(post.originalPrice).toFixed(2).replace('.', ',');
  const disc = Number(post.discountPercent);
  const titleShort = (post.title || '').length > 60 ? (post.title || '').slice(0, 57) + '...' : (post.title || '');

  const tags: Record<string, string> = {
    // Tag personalizzati dal DB — le assegnazioni esplicite sotto hanno priorità
    ...customTags,
    // Assegnazioni esplicite: sovrascrivono sempre i tag del DB
    '{titolo}':          esc(post.title),
    '{titoloup}':        esc((post.title || '').toUpperCase()),
    '{titoloshort}':     esc(titleShort),
    '{prezzo}':          discPrice,
    '{prezzo_scontato}': discPrice,
    '{oldprezzo}':       origPrice,
    '{sconto}':          String(disc),
    '{perc}':            `-${disc}%`,
    '{valuta}':          valuta,
    '{link_affiliato}':  affiliateUrl,
    '{link}':            affiliateUrl,
    '{minimo_storico}':  post.isHistoricalLow ? (customTags['{minimo_storico}'] || '🏆 MINIMO STORICO!') : '',
    '{terminata}':       terminataValue ?? '',
    '{custom}':          esc(post.customText || ''),
    '{store}':           post.platform === 'amazon' ? 'Amazon' : 'AliExpress',
    '{storeup}':         post.platform === 'amazon' ? 'AMAZON' : 'ALIEXPRESS',
    '{store_emoji_amz}': post.platform === 'amazon' ? (customTags['{store_emoji_amz}'] || '') : '',
    '{store_emoji_ali}': post.platform === 'aliexpress' ? (customTags['{store_emoji_ali}'] || '') : '',
    '{testo_sconto}':    resolveDiscountRangeTag(customTags['{testo_sconto}'] || '', disc),
    '{countryflag}':     post.shipFromCountry ? codeToFlag(post.shipFromCountry) : (post.platform === 'aliexpress' ? '' : '🇮🇹'),
    '{country}':         post.shipFromCountry ? codeToCountryName(post.shipFromCountry) : (post.platform === 'aliexpress' ? '' : 'Italia'),
    '{countryup}':       (post.shipFromCountry ? codeToCountryName(post.shipFromCountry) : (post.platform === 'aliexpress' ? '' : 'Italia')).toUpperCase(),
    '{giorno}':          giorni[now.getDay()],
    '{ora}':             `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    '{data}':            `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`,
    '{stelle}':          post.stelle || '',
    '{recensioni}':      post.recensioni || '',
    '{cat}':             post.cat || '',
    '{author}':          esc(post.author || ''),
    '{coupon}':          (post as any).boxcoupon ? '' : ((post.coupon === 'coupon' ? '' : post.coupon) || ''),
    '{boxcoupon}':       (post as any).boxcoupon ? (customTags['{boxcoupon}'] || 'Abilita il coupon prima di acquistare') : '',
    '{checkout}':        (post as any).checkout || '',
    '{emojicat}':        getProductEmoji(post.title || '', post.cat || ''),
  };

  // Aggiunge tagOverrides per tag non già in tags (custom per-post)
  const tagOverrides = (post.tagOverrides ?? {}) as Record<string, string>;
  for (const [tagName, val] of Object.entries(tagOverrides)) {
    if (!(tagName in tags)) tags[tagName] = val || '';
  }


  const SENTINEL = '\x01';
  const knownTagNames = new Set(Object.keys(tags));

  function applyConditionals(text: string): string {
    let prev = '';
    let cur = text;
    while (prev !== cur) {
      prev = cur;
      cur = cur.replace(/\{_((?:(?!\{_)[\s\S])*?)_\}/g, (_, inner) => {
        let hasEmpty = false;
        let resolved = inner;
        for (const [tag, val] of Object.entries(tags)) {
          if (inner.includes(tag)) {
            if (!val || val.trim() === '') hasEmpty = true;
            resolved = resolved.split(tag).join(val);
          }
        }
        const found = inner.match(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/g) ?? [];
        for (const t of found) {
          if (!knownTagNames.has(t)) { hasEmpty = true; break; }
        }
        return hasEmpty ? SENTINEL : resolved;
      });
    }
    return cur;
  }

  let t = applyConditionals(contenuto);

  for (const [tag, val] of Object.entries(tags)) {
    t = t.split(tag).join(val);
  }
  // Tag {emoji_...} non risolti → rimuovi silenziosamente
  t = t.replace(/\{emoji_[a-zA-Z0-9_]+\}/g, '');
  t = t.replace(/~~([^~]+)~~/g, '<s>$1</s>');

  // Rimuovi righe che contenevano solo blocchi condizionali vuoti
  t = t.split('\n').filter(line => {
    if (!line.includes(SENTINEL)) return true;
    return line.replace(/\x01/g, '').trim() !== '';
  }).map(line => line.replace(/\x01/g, '')).join('\n');

  return t;
}

async function fetchOfferingId(domain: string, asin: string): Promise<string | null> {
  try {
    const res = await fetch(`https://${domain}/dp/${asin}`, {
      signal: AbortSignal.timeout(6000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'it-IT,it;q=0.9',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const m = html.match(/"offerListingID"\s*:\s*"([^"]+)"/)
      ?? html.match(/name="offerListingID"\s+value="([^"]+)"/)
      ?? html.match(/value="([^"]+)"\s+name="offerListingID"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function buildKeyboard(
  contenuto: string | undefined,
  post: Record<string, any>,
  affiliateUrl: string,
  ptCtx?: { config: PostTapConfig; userId: string; botToken: string },
): Promise<object | undefined> {
  if (!contenuto?.trim()) return undefined;

  const waText = encodeURIComponent(`${post.title ?? ''}\n${affiliateUrl}`);
  let addToCartUrl = affiliateUrl;
  let buyNowUrl = affiliateUrl;
  if (post.platform === 'amazon' && post.productId) {
    try {
      const u = new URL(affiliateUrl);
      const tag = u.searchParams.get('tag') ?? '';
      addToCartUrl = `${u.origin}/gp/aws/cart/add.html?ASIN.1=${post.productId}&Quantity.1=1${tag ? `&tag=${tag}` : ''}`;
      if (contenuto.includes('{buynow}')) {
        const offeringId = await fetchOfferingId(u.hostname, post.productId);
        buyNowUrl = offeringId
          ? `${u.origin}/checkout/entry/buynow?buyNow=1&quantity=1&asin=${post.productId}${tag ? `&tag=${tag}` : ''}&offeringID=${encodeURIComponent(offeringId)}`
          : `${u.origin}/dp/${post.productId}${tag ? `?tag=${tag}` : ''}`;
      } else {
        buyNowUrl = `${u.origin}/dp/${post.productId}${tag ? `?tag=${tag}` : ''}`;
      }
    } catch { /* fallback */ }
  }

  // PostTap: wrappa {link} e {buynow} se abilitato
  const ptName = (post.title ?? '').slice(0, 120);
  const ptCfg = ptCtx?.config;
  const ptOpts = ptCtx ? { userId: ptCtx.userId, botToken: ptCtx.botToken } : {};
  const [ptLink, ptBuyNow] = await Promise.all([
    wrapWithPostTap(affiliateUrl, ptName, ptCfg, ptOpts),
    wrapWithPostTap(buyNowUrl, ptName, ptCfg, ptOpts),
  ]);

  const urlTags: Record<string, string> = {
    '{link}':       ptLink,
    '{link_affiliato}': ptLink,
    '{addtocart}':  addToCartUrl,
    '{buynow}':     ptBuyNow,
    '{whatsapp}':   `https://api.whatsapp.com/send?text=${waText}`,
    '{app}':        affiliateUrl,
    '{amici}':      affiliateUrl,
    '{grafico}':    affiliateUrl,
  };

  const COLOR_MAP: Record<string, string> = { g: 'success', r: 'danger', b: 'primary' };

  const rows = contenuto.trim().split('\n').filter(r => r.trim());
  const keyboard = rows.map(row => {
    const btns = row.split('&&').map(b => b.trim()).filter(Boolean);
    return btns.map(btn => {
      const colorMatch = btn.match(/^#([grb])\s+/);
      const style = colorMatch ? COLOR_MAP[colorMatch[1]] : undefined;
      const clean = colorMatch ? btn.slice(colorMatch[0].length) : btn;
      const sepMatch = clean.match(/^(.*)\s*-\s*(\{[a-zA-Z_][a-zA-Z0-9_]*\}|https?:\/\/.+)$/)
        ?? clean.match(/^(.*)\s+-\s+(.+)$/);
      if (!sepMatch) return null;
      const text = sepMatch[1].trim();
      const rawUrl = sepMatch[2].trim();
      // {buynow} bypassa la pagina prodotto: nascondilo se c'è un coupon da inserire
      // o da spuntare. Se lo sconto è automatico al checkout, il bottone rimane.
      if (rawUrl === '{buynow}' && (post.coupon || post.boxcoupon)) return null;
      let url = rawUrl;
      for (const [tag, val] of Object.entries(urlTags)) {
        url = url.split(tag).join(val);
      }
      if (!text) return null;
      if (url === '{poll}' || url.includes('{poll}')) {
        return { text, callback_data: 'poll_' + Math.random().toString(36).slice(2, 6), ...(style ? { style } : {}) };
      }
      if (!url) return null;
      return { text, url, ...(style ? { style } : {}) };
    }).filter(Boolean);
  }).filter(r => r.length > 0);

  if (!keyboard.length) return undefined;
  return { inline_keyboard: keyboard };
}

export default withErrorHandler(async (req: VercelRequest, res: VercelResponse) => {
  if (!allowMethods(['POST', 'PUT', 'DELETE', 'PATCH'], req, res)) return;
  const userId = requireUserId(req, res);
  if (!userId) return;
  const { id } = req.query as { id: string };

  // ── DELETE ──────────────────────────────────────────────────
  if (req.method === 'DELETE') {
    await sql`DELETE FROM posts WHERE id = ${id} AND user_id = ${userId}`;
    res.json({ ok: true });
    return;
  }

  // ── PUT — update post ────────────────────────────────────────
  if (req.method === 'PUT') {
    const p = req.body ?? {};
    const [row] = await sql`
      UPDATE posts SET
        title = ${p.title}, image = ${p.image},
        original_price = ${p.originalPrice}, discounted_price = ${p.discountedPrice},
        discount_percent = ${p.discountPercent}, custom_text = ${p.customText},
        is_historical_low = ${p.isHistoricalLow}, template_id = ${p.templateId},
        layout_id = ${p.layoutId}, emoji = ${p.emoji}
      WHERE id = ${id} AND user_id = ${userId}
      RETURNING
        id, platform, source_url AS "sourceUrl", product_id AS "productId",
        title, image, original_price::float AS "originalPrice",
        discounted_price::float AS "discountedPrice", discount_percent AS "discountPercent",
        custom_text AS "customText", is_historical_low AS "isHistoricalLow",
        template_id AS "templateId", layout_id AS "layoutId", emoji
    `;
    if (!row) { res.status(404).json({ error: 'Not found' }); return; }
    res.json(row);
    return;
  }

  // ── PATCH — edit already-published Telegram message ─────────
  if (req.method === 'PATCH') {
    // un solo intervento alla volta sullo stesso messaggio (controlli automatici, price-watch, modifiche manuali)
    // chiave del messaggio Telegram reale (dal database: non dal client)
    const [rigaMsg] = await sql`SELECT chat_id, message_id FROM published_posts WHERE id = ${id} AND user_id = ${userId}`.catch(() => [] as any[]);
    const chiaveMsg = chiaveMessaggio(rigaMsg?.chat_id ?? (req.body ?? {}).chatId, rigaMsg?.message_id ?? (req.body ?? {}).messageId, id);
    if (!provaBloccare(chiaveMsg)) { res.status(409).json({ error: 'Messaggio in aggiornamento da un controllo automatico: riprova fra poco' }); return; }
    try {
    const {
      action,
      chatId, messageId, newCaption, terminata, newImage,
      telegramMode, telegramText, layoutContenuto: patchLayout, postData,
      multiItemIndex, multiItemAll, updatedFields,
    } = req.body ?? {};
    // Il messaggio Telegram indicato dal client deve essere un messaggio registrato a nome di questo utente, in un canale che
    // l'utente amministra (prima: qualsiasi chatId/messageId in cui il bot è amministratore, anche di altri utenti).
    if (chatId && messageId && !isInternalRequest(req)) {
      const esito = await verificaMessaggio(sql, userId, chatId, messageId);
      if (esito !== 'consentito') { rifiuta(res, esito, 'messaggio'); return; }
    }

    // ── action: editPublished — modifica completa di un post pubblicato ──────
    if (action === 'editPublished') {
      if (!chatId || !messageId) { res.status(400).json({ error: 'chatId and messageId required' }); return; }
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      if (!botToken) { res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN non configurato' }); return; }
      const tgBase2 = `https://api.telegram.org/bot${botToken}`;
      const uf = updatedFields ?? {};

      // Aggiorna DB
      if (typeof multiItemIndex === 'number') {
        // Aggiorna un singolo item dentro multi_items
        await sql`
          UPDATE published_posts
          SET multi_items = jsonb_set(
            COALESCE(multi_items, '[]'::jsonb),
            ${sql`ARRAY[${String(multiItemIndex)}, 'title']`},
            ${sql`to_jsonb(${uf.title ?? ''}::text)`}
          )
          WHERE id = ${id} AND user_id = ${userId}
        `.catch(() => {});
        // Aggiorna i campi numerici e customText per il singolo item
        await sql`
          UPDATE published_posts
          SET multi_items = (
            SELECT jsonb_agg(
              CASE WHEN (elem->>'id') = ${uf.itemId ?? ''} OR idx = ${multiItemIndex}
              THEN elem || jsonb_build_object(
                'title', ${uf.title ?? ''}::text,
                'price', ${String(uf.discountedPrice ?? 0)},
                'originalPrice', ${Number(uf.originalPrice ?? 0)},
                'discountPercent', ${Number(uf.discountPercent ?? 0)},
                'customText', ${uf.customText ?? ''}::text
              )
              ELSE elem END
            )
            FROM jsonb_array_elements(COALESCE(multi_items, '[]'::jsonb)) WITH ORDINALITY AS t(elem, idx)
          )
          WHERE id = ${id} AND user_id = ${userId}
        `.catch(() => {});
      } else {
        // Aggiorna post singolo
        await sql`
          UPDATE published_posts SET
            title = ${uf.title ?? ''},
            original_price = ${Number(uf.originalPrice ?? 0)},
            discounted_price = ${Number(uf.discountedPrice ?? 0)},
            discount_percent = ${Number(uf.discountPercent ?? 0)},
            custom_text = ${uf.customText ?? ''},
            is_historical_low = ${uf.isHistoricalLow ?? false}
          WHERE id = ${id} AND user_id = ${userId}
        `.catch(() => {});
      }

      // Tastiera originale: senza reply_markup Telegram la cancellerebbe con la modifica
      const editKeyboard = await keyboardForPublishedId(id).catch(() => undefined);
      // Aggiorna Telegram — se c'è newImage usa editMessageMedia (sostituisce foto + didascalia)
      if (newImage && typeof newImage === 'string' && newImage.startsWith('data:')) {
        const base64ep = newImage.replace(/^data:image\/\w+;base64,/, '');
        const imgBufEp = Buffer.from(base64ep, 'base64');
        const formEp = new FormData();
        formEp.append('chat_id', chatId);
        formEp.append('message_id', String(messageId));
        const mediaObjEp: Record<string, string> = { type: 'photo', media: 'attach://photo' };
        if (newCaption) { mediaObjEp.caption = safeCaption(String(newCaption), 1024); mediaObjEp.parse_mode = 'HTML'; }
        formEp.append('media', JSON.stringify(mediaObjEp));
        if (editKeyboard) formEp.append('reply_markup', JSON.stringify(editKeyboard));
        formEp.append('photo', new Blob([imgBufEp], { type: 'image/jpeg' }), 'photo.jpg');
        const tgRep = await fetch(`${tgBase2}/editMessageMedia`, { method: 'POST', body: formEp });
        const tgDep = await tgRep.json() as { ok: boolean; description?: string };
        if (!tgDep.ok) { res.status(500).json({ error: `Telegram: ${tgDep.description ?? 'errore'}` }); return; }
      } else if (newCaption) {
        // Solo testo
        const tgBody = { chat_id: chatId, message_id: messageId, caption: safeCaption(String(newCaption), 1024), parse_mode: 'HTML', ...(editKeyboard ? { reply_markup: editKeyboard } : {}) };
        let tgR = await fetch(`${tgBase2}/editMessageCaption`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tgBody) });
        let tgD = await tgR.json() as { ok: boolean; description?: string };
        if (!tgD.ok && tgD.description?.includes('there is no caption')) {
          tgR = await fetch(`${tgBase2}/editMessageText`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, message_id: messageId, text: safeCaption(String(newCaption), 4096), parse_mode: 'HTML', ...(editKeyboard ? { reply_markup: editKeyboard } : {}) }) });
          tgD = await tgR.json() as { ok: boolean; description?: string };
        }
        if (!tgD.ok) { res.status(500).json({ error: `Telegram: ${tgD.description ?? 'errore'}` }); return; }
        // Riapplica emoji animate dopo edit testo (con wrapping <tg-emoji>)
        wrapAndApplyEmoji(userId, String(chatId), Number(messageId), String(newCaption)).catch(() => {});
      }
      res.json({ ok: true });
      return;
    }

    if (!chatId || !messageId) { res.status(400).json({ error: 'chatId and messageId required' }); return; }
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) { res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN non configurato' }); return; }
    const tgBase = `https://api.telegram.org/bot${botToken}`;

    // Determina caption in base alla modalità
    let caption: string | undefined;
    if (telegramMode === 'keep') {
      caption = undefined; // non toccare il testo
    } else if (telegramMode === 'only') {
      // Per multi-post con multiItemIndex: il frontend passa newCaption già costruito
      caption = newCaption !== undefined ? String(newCaption) : (telegramText ?? '');
    } else if (telegramMode === 'append') {
      if (newCaption !== undefined) {
        // Frontend ha già costruito il testo (es. per multi-post item)
        caption = String(newCaption);
      } else {
        // Ricostruisce il testo originale dal layout + dati post, poi aggiunge la scritta
        const defaultLayout = `🔥 <b>{titolo}</b>\n\n💰 {prezzo_scontato} <s>{oldprezzo}</s>\n🏷️ Sconto: -{sconto}\n\n{custom}`;
        const affiliateUrl = postData?.sourceUrl ?? '';
        const tagRows = await sql`SELECT name, value FROM tags WHERE user_id = ${userId} OR user_id = 'legacy' ORDER BY (user_id = ${userId}) ASC`;
        const customTags: Record<string, string> = {};
        for (const tr of tagRows) customTags[tr.name as string] = tr.value as string;
        const terminataVal = customTags['{terminata}'] ?? '';
        const builtCaption = buildMessage(patchLayout || defaultLayout, postData ?? {}, affiliateUrl, undefined, customTags, terminataVal);
        caption = builtCaption || terminataVal;
      }
    } else {
      // Backward compat: vecchio formato con newCaption
      caption = terminata ? `❌ <b>OFFERTA TERMINATA</b>\n\n${newCaption ?? ''}`.trim() : (newCaption !== undefined ? String(newCaption) : undefined);
    }

    // Genera immagine terminata server-side identica al path automatico (publish.ts):
    // 1) applica il template (prezzi, badge store), 2) applica grayscale + overlay testo.
    let effectiveNewImage: string | undefined = typeof newImage === 'string' && newImage.startsWith('data:') ? newImage : undefined;

    // Se postData non arriva dal client (il client non lo invia), caricalo da published_posts
    let resolvedPostData = postData;
    if (terminata && (!resolvedPostData?.image || !String(resolvedPostData.image).startsWith('http'))) {
      const [pubRow] = await sql<any[]>`
        SELECT image, platform, original_price AS "originalPrice", discounted_price AS "discountedPrice",
               discount_percent AS "discountPercent", product_id AS "productId", source_url AS "sourceUrl", custom_text AS "customText"
        FROM published_posts WHERE id = ${id} AND user_id = ${userId} LIMIT 1
      `.catch(() => []);
      if (pubRow?.image && String(pubRow.image).startsWith('http')) resolvedPostData = pubRow;
    }

    if (terminata && !multiItemAll && typeof multiItemIndex !== 'number' && resolvedPostData?.image && String(resolvedPostData.image).startsWith('http')) {
      const baseUserIdTerm = userId.includes(':') ? userId.split(':')[0] : userId;
      try {
        const [[sRow], [tRow]] = await Promise.all([
          sql`SELECT data FROM settings WHERE user_id = ${userId} OR user_id = ${baseUserIdTerm} ORDER BY (user_id = ${userId}) DESC LIMIT 1`.catch(() => [null]),
          sql`SELECT value FROM tags WHERE name = '{terminata}' AND (user_id = ${userId} OR user_id = ${baseUserIdTerm}) ORDER BY (user_id = ${userId}) DESC LIMIT 1`.catch(() => [null]),
        ]);
        const cfgT = (typeof sRow?.data === 'string' ? JSON.parse(sRow.data) : (sRow?.data ?? {})) as Record<string, any>;
        const termCfgT = (cfgT.terminata ?? {}) as Record<string, any>;
        const termTagVal = String(tRow?.value ?? '❌ Offerta terminata');
        const effCfg = {
          grayscale: true, overlayTextColor: '#ff0000', overlayTextSize: 7, overlayTextX: 50, overlayTextY: 50,
          ...termCfgT,
          overlayText: termCfgT.overlayText || termTagVal,
        };

        // Applica prima il template (stesso comportamento del path automatico in publish.ts)
        let baseForTerm: string | Buffer = String(resolvedPostData.image);
        try {
          const [termTpl] = await sql`
            SELECT id, config FROM templates
            WHERE (user_id = ${baseUserIdTerm} OR user_id = ${userId})
              AND tipo NOT IN ('historical_low')
            ORDER BY (user_id = ${userId}) DESC, (tipo = 'normal') DESC,
                     updated_at DESC NULLS LAST, created_at DESC LIMIT 1
          `.catch(() => [null]);
          if (termTpl) {
            const termTplCfg = parseTemplateCfg(termTpl);
            if (termTplCfg) {
              const CSYM2: Record<string, string> = { EUR: '€', USD: '$', GBP: '£', JPY: '¥', CAD: 'CA$', BRL: 'R$', PLN: 'zł', RUB: '₽' };
              const cs2 = resolvedPostData.platform === 'aliexpress'
                ? ((cfgT.aliexpress?.targetCountry ?? '').toUpperCase() === 'US' ? '$' : '€')
                : (CSYM2[String(cfgT.amazon?.currency ?? 'EUR').toUpperCase()] ?? '€');
              const tplBuf = await generateTemplateImageServer(termTplCfg, String(resolvedPostData.image), String(resolvedPostData.platform ?? 'amazon'), {
                prezzo:           `${cs2}${Number(resolvedPostData.discountedPrice).toFixed(2)}`,
                prezzoPrecedente: `${cs2}${Number(resolvedPostData.originalPrice).toFixed(2)}`,
                sconto:           `-${Number(resolvedPostData.discountPercent)}%`,
              }).catch(() => null);
              if (tplBuf) {
                const b64tpl = String(tplBuf).replace(/^data:image\/\w+;base64,/, '');
                baseForTerm = Buffer.from(b64tpl, 'base64');
                console.log(`[terminata] template applicato per ${id}`);
              }
            }
          }
        } catch (e: any) {
          console.warn('[terminata] fallback a immagine grezza (no template):', e.message);
        }

        const buf = await generateTerminataImageServer(baseForTerm, effCfg);
        effectiveNewImage = `data:image/jpeg;base64,${buf.toString('base64')}`;
        console.log(`[terminata] immagine generata server-side per ${id}`);
      } catch (e: any) {
        console.warn('[terminata] fallback a immagine browser:', e.message);
      }
    }

    let tgRes: Response;
    let tgData: { ok: boolean; description?: string; error_code?: number } | null;
    // Tastiera originale del post (Telegram la cancella se l'edit non la rimanda).
    // Multi terminato per intero: nessuna tastiera, come nel path automatico.
    const termKb = (terminata && multiItemAll) ? undefined : await keyboardForPublishedId(id).catch(() => undefined);

    if (effectiveNewImage) {
      const base64 = effectiveNewImage.replace(/^data:image\/\w+;base64,/, '');
      const imgBuffer = Buffer.from(base64, 'base64');
      const form = new FormData();
      form.append('chat_id', chatId);
      form.append('message_id', String(messageId));
      const mediaObj: Record<string, string> = { type: 'photo', media: 'attach://photo' };
      if (caption !== undefined) {
        mediaObj.caption = safeCaption(caption, 1024);
        mediaObj.parse_mode = 'HTML';
      }
      form.append('media', JSON.stringify(mediaObj));
      if (termKb) form.append('reply_markup', JSON.stringify(termKb));
      form.append('photo', new Blob([imgBuffer], { type: 'image/jpeg' }), 'photo');
      tgRes = await fetch(`${tgBase}/editMessageMedia`, { method: 'POST', body: form }).catch(() => null as any);
      tgData = tgRes ? await tgRes.json().catch(() => null) as any : null;
    } else if (caption !== undefined) {
      tgRes = await fetch(`${tgBase}/editMessageCaption`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId, caption: safeCaption(caption, 1024), parse_mode: 'HTML', ...(termKb ? { reply_markup: termKb } : {}) }),
      }).catch(() => null as any);
      tgData = tgRes ? await tgRes.json().catch(() => null) as any : null;
      if (tgData && !tgData.ok && tgData.description?.includes('there is no caption')) {
        tgRes = await fetch(`${tgBase}/editMessageText`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, message_id: messageId, text: safeCaption(caption, 4096), parse_mode: 'HTML', ...(termKb ? { reply_markup: termKb } : {}) }),
        }).catch(() => null as any);
        tgData = tgRes ? await tgRes.json().catch(() => null) as any : null;
      }
    } else {
      tgData = { ok: true }; // keep mode senza nuova immagine: niente da fare
    }

    // Database coerente con Telegram (prima: chiusura registrata SEMPRE, anche se la modifica falliva)
    const esitoTg = esitoTelegram(tgData);
    if (terminata && !chiusuraRegistrabile(esitoTg)) {
      const msg = esitoTg === 'temporaneo' ? 'Telegram non raggiungibile o occupato: riprova fra poco (offerta non segnata come terminata)'
        : esitoTg === 'permessi' ? 'Il bot non ha i permessi per modificare il messaggio (offerta non segnata come terminata)'
        : `Telegram ha rifiutato la modifica: ${tgData?.description ?? 'errore'} (offerta non segnata come terminata)`;
      res.status(esitoTg === 'temporaneo' ? 503 : esitoTg === 'permessi' ? 403 : 502).json({ error: msg, esito: esitoTg }); return;
    }
    if (terminata) {
      if (typeof multiItemIndex === 'number') {
        // Marca solo il singolo item come terminato + aggiorna terminata row se tutti terminati
        await sql`
          UPDATE published_posts
          SET multi_items = (
            SELECT jsonb_agg(
              CASE WHEN idx - 1 = ${multiItemIndex}
              THEN elem || '{"terminata":true}'::jsonb
              ELSE elem END
            )
            FROM jsonb_array_elements(COALESCE(multi_items, '[]'::jsonb)) WITH ORDINALITY AS t(elem, idx)
          )
          WHERE id = ${id} AND user_id = ${userId}
        `.catch(() => {});
        // Se tutti gli item sono terminati, marca anche il post come terminato
        await sql`
          UPDATE published_posts
          SET terminata = true
          WHERE id = ${id} AND user_id = ${userId}
            AND (
              SELECT bool_and((elem->>'terminata')::boolean)
              FROM jsonb_array_elements(COALESCE(multi_items, '[]'::jsonb)) AS elem
            ) = true
        `.catch(() => {});
      } else if (multiItemAll) {
        // Marca tutti gli item come terminati in un'unica query
        await sql`
          UPDATE published_posts
          SET multi_items = (
            SELECT jsonb_agg(elem || '{"terminata":true}'::jsonb)
            FROM jsonb_array_elements(COALESCE(multi_items, '[]'::jsonb)) AS elem
          ),
          terminata = true
          WHERE id = ${id} AND user_id = ${userId}
        `.catch(() => {});
      } else {
        await sql`UPDATE published_posts SET terminata = true WHERE id = ${id} AND user_id = ${userId}`.catch(() => {});
      }
    }

    if (!tgData?.ok && !(esitoTg === 'gia' || (terminata && esitoTg === 'non-disponibile'))) { res.status(500).json({ error: `Telegram: ${tgData?.description ?? 'errore'}`, esito: esitoTg }); return; }
    if (esitoTg === 'non-disponibile') { res.json({ ok: true, nota: 'Messaggio non più presente su Telegram: offerta segnata come terminata' }); return; }

    // Riapplica emoji animate dopo ogni edit (editMessageCaption le perde)
    // Wrappa le emoji di testo in <tg-emoji> prima di chiamare applyCustomEmoji
    if (caption !== undefined && messageId) {
      wrapAndApplyEmoji(userId, String(chatId), Number(messageId), caption).catch(() => {});
    }

    res.json({ ok: true });
    return;
    } finally { sblocca(chiaveMsg); }
  }

  // ── POST — publish to Telegram ───────────────────────────────
  const { post, layoutContenuto, keyboardContenuto, disableNotification = true, channelOverride: bodyChannel, multiImageUrls } = req.body ?? {};
  let { generatedImage } = req.body ?? {};
  console.log('[publish] disableNotification from body:', req.body?.disableNotification, '→ resolved:', disableNotification);
  if (!post) { res.status(400).json({ error: 'post required' }); return; }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  console.log('[publish] start userId:', userId, 'botToken:', botToken ? `set(${botToken.length}chars)` : 'MISSING');
  if (!botToken) { res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN non configurato su Vercel → vai in Vercel Settings → Environment Variables' }); return; }

  const [settingsRow] = await sql`SELECT data FROM settings WHERE user_id = ${userId}`;
  const rawData = settingsRow?.data ?? {};
  const cfg = (typeof rawData === 'string' ? JSON.parse(rawData) : rawData) as Record<string, any>;

  // Profili secondari (userId:channelId): eredita settings dal profilo base se mancanti
  const baseUserId = userId.includes(':') ? userId.split(':')[0] : userId;
  if (baseUserId !== userId && !settingsRow) {
    const [baseRow] = await sql`SELECT data FROM settings WHERE user_id = ${baseUserId}`.catch(() => [null]);
    if (baseRow) {
      const baseCfg = (typeof baseRow.data === 'string' ? JSON.parse(baseRow.data) : (baseRow.data ?? {})) as Record<string, any>;
      if (!cfg.amazon) cfg.amazon = { ...baseCfg.amazon, affiliateTag: '' }; // tag NON ereditato
      if (!cfg.aliexpress) cfg.aliexpress = { ...baseCfg.aliexpress };
      if (!cfg.channels?.length && baseCfg.channels?.length) cfg.channels = baseCfg.channels;
    }
  }

  const envChannelOverride = process.env.CHANNEL_OVERRIDE || '';
  // Profili secondari: userId = "primaryId:channelId" — se channels non salvato usa il channelId dall'ID
  const channelFromId = userId.includes(':') ? userId.split(':')[1] : null;
  const cfgChannels = Array.isArray(cfg.channels) ? cfg.channels.filter(Boolean) : [];
  const channels: string[] = envChannelOverride
    ? [envChannelOverride]
    : cfgChannels.length > 0 ? cfgChannels : channelFromId ? [channelFromId] : [];
  console.log('[publish] channels from settings:', channels, '| bodyChannel:', bodyChannel);
  if (!channels.length) {
    res.status(400).json({ error: 'Nessun canale Telegram configurato. Vai in Impostazioni → Canali Telegram.' });
    return;
  }
  // Se env override attivo, ignora la scelta dal body (sicurezza dev)
  const channel = envChannelOverride
    ? channels[0]
    : (bodyChannel ? String(bodyChannel) : channels[0]);
  console.log('[publish] channel selected:', channel);
  // Canale scelto dal client (o dal profilo indicato dal client): deve essere configurato per l'utente e da lui amministrato
  if (!envChannelOverride && !isInternalRequest(req)) {
    const esito = await verificaCanale(sql, userId, channel);
    if (esito !== 'consentito') { rifiuta(res, esito); return; }
  }

  // Build affiliate URL: per Amazon ricostruisce sempre con il tag dell'utente corrente
  // per evitare che post copiati da altri canali usino il tag affiliato sbagliato
  let affiliateUrl: string = '';
  if (post.platform === 'amazon' && post.productId && cfg.amazon?.affiliateTag) {
    const mktCode = (cfg.amazon?.marketplace ?? 'IT').toUpperCase();
    const domain = MARKETPLACE_DOMAINS[mktCode] ?? 'www.amazon.it';
    affiliateUrl = `https://${domain}/dp/${post.productId}?tag=${cfg.amazon.affiliateTag}`;
  } else {
    affiliateUrl = post.sourceUrl ?? '';
  }

  const defaultLayout = `🔥 <b>{titolo}</b>\n\n💰 {prezzo_scontato} <s>{prezzo}</s>\n🏷️ Sconto: -{sconto}\n\n{custom}`;
  const aliCurrency = post.platform === 'aliexpress'
    ? (ALI_CURRENCY_SYM[(cfg.aliexpress?.targetCountry ?? '').toUpperCase()] ?? '€')
    : '€';

  // Carica tag personalizzati dal DB (incluse emoji animate)
  const tagRows = await sql`
    SELECT name, value FROM tags
    WHERE user_id = ${userId} OR user_id = 'legacy'
    ORDER BY (user_id = ${userId}) ASC
  `;
  const customTags: Record<string, string> = {};
  for (const tr of tagRows) {
    customTags[tr.name as string] = tr.value as string;
  }

  // PostTap: carica config dalla tabella dedicata (non dalle settings per evitare limite 10k)
  const baseUserIdPt = userId.includes(':') ? userId.split(':')[0] : userId;
  const ptRowResult = await sql`SELECT enabled, cookie FROM posttap_sessions WHERE user_id = ${baseUserIdPt}`.catch((e: any) => { console.error('[posttap] SQL error:', e.message); return [] as any[]; });
  const [ptRow] = ptRowResult;
  console.log(`[posttap] DB lookup: baseUserIdPt=${baseUserIdPt} found=${!!ptRow} enabled=${ptRow?.enabled} hasCookie=${!!ptRow?.cookie} platform=${post.platform}`);
  const ptConfig: PostTapConfig | undefined = ptRow?.enabled && ptRow?.cookie
    ? { enabled: true, cookie: ptRow.cookie }
    : undefined;
  // PostTap supporta solo Amazon — per AliExpress usa il link originale
  const ptActive = ptConfig && post.platform === 'amazon' ? ptConfig : undefined;
  console.log(`[posttap] ptConfig=${!!ptConfig} ptActive=${!!ptActive} affiliateUrl="${affiliateUrl.slice(0, 60)}"`);
  const ptCtx = ptActive ? { config: ptActive, userId, botToken } : undefined;
  const ptAffiliateUrl = await wrapWithPostTap(affiliateUrl, post.title ?? '', ptActive, { userId, botToken });

  let messageText = buildMessage(layoutContenuto || defaultLayout, post, ptAffiliateUrl, aliCurrency, customTags);

  // Multi-post con PostTap: il frontend pre-espande il layout sostituendo {link} con URL originali.
  // Se PostTap è attivo e ci sono più prodotti, ricostruiamo lato server per applicare i shortlink.
  const multiPostsBody: any[] = Array.isArray(req.body?.multiPosts) ? req.body.multiPosts : [];
  if (multiPostsBody.length > 1 && ptActive) {
    const [mlRow] = await sql`
      SELECT body FROM layouts
      WHERE (user_id = ${userId} OR user_id = ${baseUserId}) AND tipo = 'multi'
      ORDER BY updated_at DESC NULLS LAST, created_at DESC LIMIT 1
    `.catch(() => [null]);
    const defaultMultiLayout = '{_<b>{custom}</b>_}\n<b>{titoloshort}</b>\n🟥#{store}\n💶 A soli: <b>{prezzo}{valuta}</b> invece di: <s>{oldprezzo}€</s>\n{_🎟 <b>Coupon:</b> {coupon}_}\n👉 <a href="{link}">ACQUISTA ORA</a>\n➿➿➿➿➿➿➿➿➿➿➿➿';
    const multiTpl = (mlRow?.body && !mlRow.body.includes('{lista_prodotti}')) ? mlRow.body : defaultMultiLayout;
    const perProductTexts = await Promise.all(multiPostsBody.map(async (mp: any) => {
      const mpPlatform = mp.platform ?? 'amazon';
      let mpUrl = mp.sourceUrl ?? '';
      if (!mpUrl && mpPlatform === 'amazon' && mp.productId && cfg.amazon?.affiliateTag) {
        const mktCode = (cfg.amazon?.marketplace ?? 'IT').toUpperCase();
        const domain = MARKETPLACE_DOMAINS[mktCode] ?? 'www.amazon.it';
        mpUrl = `https://${domain}/dp/${mp.productId}?tag=${cfg.amazon.affiliateTag}`;
      }
      const ptMpUrl = mpPlatform === 'amazon'
        ? await wrapWithPostTap(mpUrl, mp.title ?? '', ptActive, { userId, botToken })
        : mpUrl;
      return buildMessage(multiTpl, mp, ptMpUrl, aliCurrency, customTags);
    }));
    messageText = perProductTexts.join('\n');
    console.log(`[posttap] multi-post: ricostruiti ${multiPostsBody.length} testi con PostTap`);
  }

  // Applica emoji animate: solo per il profilo/canale corrente (userId esatto)
  const emojiRowsP = await sql`
    SELECT emoji_char, custom_emoji_id
    FROM emoji_ids
    WHERE user_id = ${userId}
  `.catch(() => [] as any[]);
  for (const { emoji_char, custom_emoji_id } of emojiRowsP as { emoji_char: string; custom_emoji_id: string }[]) {
    if (emoji_char && custom_emoji_id && messageText.includes(emoji_char)) {
      messageText = messageText.split(emoji_char).join(`<tg-emoji emoji-id="${custom_emoji_id}">${emoji_char}</tg-emoji>`);
    }
  }

  const replyMarkup = await buildKeyboard(keyboardContenuto, post, affiliateUrl, ptCtx)
    ?? (affiliateUrl ? { inline_keyboard: [[{ text: post.platform === 'amazon' ? '🛒 Acquista su Amazon' : '🛒 Acquista su AliExpress', url: ptAffiliateUrl }]] } : undefined);

  const tgBase = `https://api.telegram.org/bot${botToken}`;

  // Per multi post: rigenera sempre la griglia con barra e prezzi dal template
  if (Array.isArray(multiImageUrls) && multiImageUrls.length > 1) {
    const baseUserId = userId.includes(':') ? userId.split(':')[0] : userId;
    const tplId = post?.templateId;
    const [tplRow] = tplId && tplId !== 'tpl1'
      ? await sql`SELECT config FROM templates WHERE id = ${tplId} AND (user_id = ${baseUserId} OR user_id = ${userId}) LIMIT 1`.catch(() => [null])
      : await sql`SELECT config FROM templates WHERE (user_id = ${baseUserId} OR user_id = ${userId}) ORDER BY (user_id = ${userId}) DESC, updated_at DESC NULLS LAST LIMIT 1`.catch(() => [null]);
    const tplCfg = tplRow ? (typeof tplRow.config === 'string' ? JSON.parse(tplRow.config) : (tplRow.config ?? {})) : null;
    const mb = (tplCfg?.multiBar ?? {}) as Record<string, any>;
    const mpr = (tplCfg?.multiPrice ?? {}) as Record<string, any>;

    const multiPostsArr: any[] = Array.isArray(req.body?.multiPosts) ? req.body.multiPosts : [];
    const mprCurrencyPos: 'before' | 'after' = mpr.currencyPos === 'after' ? 'after' : 'before';
    const multiPrices = multiPostsArr.map((mp: any) => {
      const price = Number(mp.discountedPrice ?? 0);
      if (price <= 0) return '';
      const sym = mp.platform === 'aliexpress'
        ? (ALI_CURRENCY_SYM[(cfg.aliexpress?.targetCountry ?? '').toUpperCase()] ?? '€') : '€';
      const formatted = price.toFixed(2).replace('.', ',');
      return mprCurrencyPos === 'after' ? `${formatted}${sym}` : `${sym}${formatted}`;
    });

    const composita = await generateMultiImageServer(multiImageUrls, {
      barEnabled:    !!mb.enabled,
      barSrc:        mb.src ?? null,
      barHeight:     Number(mb.height   ?? 60),
      priceEnabled:  !!mpr.enabled,
      prices:        multiPrices,
      priceBgColor:  String(mpr.bgColor   ?? '#1a1a1a'),
      priceTextColor: String(mpr.textColor ?? '#ffffff'),
      priceHeight:   Number(mpr.height    ?? 36),
      fontFamily:    String(mpr.fontFamily ?? 'Arial'),
    });
    if (composita) {
      generatedImage = composita;
      console.log(`[publish] composita multi generata server-side (${multiImageUrls.length} img, bar=${!!mb.enabled && !!mb.src} price=${!!mpr.enabled})`);
    }
  }

  const hasImage = post.image && post.image !== 'placeholder.jpg' && post.image.startsWith('http');

  // Il canale scelto (anche quello passato dalla Mini App) deve essere un canale configurato di questo utente: niente invii verso
  // canali eliminati o di altri utenti. CHANNEL_OVERRIDE (sviluppo) resta come oggi.
  const invioManuale = envChannelOverride ? null : await iniziaInvio(sql, userId, channel);
  if (invioManuale === 'rimosso') { res.status(403).json({ error: 'Canale non configurato per questo profilo' }); return; }
  if (invioManuale === 'sconosciuto') { res.status(503).json({ error: 'Verifica del canale non riuscita, riprova' }); return; }
  try {
  let tgRes: Response;
  if (generatedImage && typeof generatedImage === 'string' && generatedImage.startsWith('data:')) {
    const base64 = generatedImage.replace(/^data:image\/\w+;base64,/, '');
    const imgBuffer = Buffer.from(base64, 'base64');
    const form = new FormData();
    form.append('chat_id', channel);
    form.append('photo', new Blob([imgBuffer], { type: 'image/jpeg' }), 'post.jpg');
    form.append('caption', safeCaption(messageText, 1024));
    form.append('parse_mode', 'HTML');
    if (disableNotification) form.append('disable_notification', 'true');
    if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
    tgRes = await fetch(`${tgBase}/sendPhoto`, { method: 'POST', body: form });
  } else if (hasImage) {
    tgRes = await fetch(`${tgBase}/sendPhoto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: channel,
        photo: post.image,
        caption: safeCaption(messageText, 1024),
        parse_mode: 'HTML',
        ...(disableNotification ? { disable_notification: true } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
  } else {
    tgRes = await fetch(`${tgBase}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: channel,
        text: messageText,
        parse_mode: 'HTML',
        ...(disableNotification ? { disable_notification: true } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
  }

  const tgData = await tgRes.json() as { ok: boolean; result?: { message_id: number; chat?: { id: number } }; description?: string };
  console.log('[publish]', channel, hasImage ? 'photo' : 'text', tgRes.status, tgData.ok ? 'ok' : tgData.description);

  if (!tgData.ok) {
    res.status(500).json({ error: `Telegram: ${tgData.description ?? 'errore sconosciuto'}` });
    return;
  }

  const messageId = tgData.result?.message_id ?? 0;
  const chatId = String(tgData.result?.chat?.id ?? channel);

  // Edit MTProto per emoji animate (il Bot API le ignora, GramJS le applica)
  if (messageId) {
    const htmlForEdit = hasImage
      ? safeCaption(messageText, 1024)
      : messageText.slice(0, 4096);
    applyCustomEmoji({ baseUserId, chatId, messageId, htmlText: htmlForEdit, enabled: cfg.emojiAnimated?.enabled !== false }).catch(() => {});
  }

  res.json({ ok: true, messageId, chatId });
  } finally { if (invioManuale && typeof invioManuale !== 'string') invioManuale.fine(); }
});
