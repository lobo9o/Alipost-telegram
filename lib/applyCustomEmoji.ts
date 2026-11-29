// GramJS bug: _parseMessageText rimuove i MessageEntityTextUrl il cui URL contiene "+"
// (es. tutti i link invite t.me/+XXX). Bypassiamo usando HTMLParser.parse() direttamente
// e passando le entità via formattingEntities invece di parseMode:'html'.
import { HTMLParser } from 'telegram/extensions/html';
import { Api } from 'telegram';

// Emoji personalizzate che Telegram ha già rifiutato (pacchetto cancellato o documento non valido):
// vengono tolte in anticipo dalle modifiche successive, così non fanno fallire tutto il messaggio.
// Solo in memoria (si azzera al riavvio); limite di dimensione per sicurezza.
const emojiNonValide = new Set<string>();
const MAX_NON_VALIDE = 500;

type Entita = any;
const isCustom = (e: Entita) => e?.className === 'MessageEntityCustomEmoji';
const idDi = (e: Entita) => String(e.documentId);

// Chiede a Telegram i documenti delle emoji del messaggio e restituisce gli ID non utilizzabili:
// documento assente, oppure emoji il cui pacchetto non esiste più (stickerset vuoto).
async function trovaNonValide(client: any, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const docs: any[] = await client.invoke(new Api.messages.GetCustomEmojiDocuments({
    documentId: ids.map(id => BigInt(id) as any),
  }));
  const validi = new Set<string>();
  for (const d of docs ?? []) {
    if (!d || d.className !== 'Document') continue;
    const attr = (d.attributes ?? []).find((a: any) => a?.className === 'DocumentAttributeCustomEmoji');
    const set = attr?.stickerset;
    if (attr && set && set.className !== 'InputStickerSetEmpty') validi.add(String(d.id));
  }
  return ids.filter(id => !validi.has(id));
}

export async function applyCustomEmoji(opts: {
  baseUserId: string;
  chatId: string;
  messageId: number;
  htmlText: string;
  enabled?: boolean;
}): Promise<void> {
  const { baseUserId, chatId, messageId, htmlText, enabled = true } = opts;
  console.log(`[emoji-edit] called: enabled=${enabled} msgId=${messageId} chatId=${chatId} hasTgEmoji=${!!htmlText?.includes('<tg-emoji')} htmlLen=${htmlText?.length ?? 0}`);
  if (!enabled) return;
  if (!messageId || !chatId || !htmlText) return;

  if (!htmlText.includes('<tg-emoji')) return;

  const getTgClient: ((id: string) => any) | undefined = (globalThis as any).__getTgClient;
  const client = getTgClient?.(baseUserId);
  console.log(`[emoji-edit] client lookup baseUserId=${baseUserId} found=${!!client}`);
  if (!client) {
    console.log(`[emoji-edit] nessun client MTProto per ${baseUserId}, skip`);
    return;
  }

  const [parsedText, tutte] = HTMLParser.parse(htmlText);
  // Le emoji già note come non valide restano come emoji normali (il testo non cambia, solo l'animazione)
  let formattingEntities = tutte.filter((e: Entita) => !(isCustom(e) && emojiNonValide.has(idDi(e))));
  const tolteSubito = tutte.length - formattingEntities.length;
  const preview = htmlText.slice(0, 120).replace(/\n/g, '↵');
  console.log(`[emoji-edit] editMessage chatId=${chatId} msgId=${messageId} htmlLen=${htmlText.length} entities=${formattingEntities.length}${tolteSubito ? ` (tolte ${tolteSubito} emoji non valide note)` : ''} preview="${preview}"`);
  const modifica = (entities: Entita[]) => (client as any).editMessage(chatId, { message: messageId, text: parsedText, formattingEntities: entities });
  try {
    await modifica(formattingEntities);
    console.log(`[emoji-edit] ✅ emoji animate applicate: chatId=${chatId} msgId=${messageId}`);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (!/DOCUMENT_INVALID/.test(msg)) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg}`);
      return;
    }
    // Un solo tentativo aggiuntivo: individua le emoji non valide e riprova senza di esse, conservando le altre
    let nonValide: string[];
    try {
      nonValide = await trovaNonValide(client, [...new Set<string>(formattingEntities.filter(isCustom).map(idDi))]);
    } catch (e2: any) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg} — verifica delle emoji non riuscita (${String(e2?.message ?? e2)}), nessun nuovo tentativo`);
      return;
    }
    if (!nonValide.length) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg} — nessuna emoji non valida individuata, nessun nuovo tentativo`);
      return;
    }
    for (const id of nonValide) if (emojiNonValide.size < MAX_NON_VALIDE) emojiNonValide.add(id);
    formattingEntities = formattingEntities.filter((x: Entita) => !(isCustom(x) && nonValide.includes(idDi(x))));
    const restanti = formattingEntities.filter(isCustom).length;
    if (!restanti) {
      console.warn(`[emoji-edit] DOCUMENT_INVALID: emoji non valide ${nonValide.join(',')} — nessun'altra emoji animata nel messaggio, nessun nuovo tentativo (il post resta con le emoji normali)`);
      return;
    }
    console.warn(`[emoji-edit] DOCUMENT_INVALID: emoji non valide ${nonValide.join(',')} — nuovo tentativo senza di esse (${restanti} emoji animate conservate)`);
    try {
      await modifica(formattingEntities);
      console.log(`[emoji-edit] ✅ emoji animate applicate (senza ${nonValide.length} non valide): chatId=${chatId} msgId=${messageId}`);
    } catch (e3: any) {
      console.warn(`[emoji-edit] errore edit dopo il nuovo tentativo (non bloccante): ${String(e3?.message ?? e3)}`);
    }
  }
}

// Solo per i test
export const _emojiNonValidePerTest = emojiNonValide;
