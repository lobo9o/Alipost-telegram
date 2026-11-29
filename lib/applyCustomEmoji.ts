// GramJS bug: _parseMessageText rimuove i MessageEntityTextUrl il cui URL contiene "+"
// (es. tutti i link invite t.me/+XXX). Bypassiamo usando HTMLParser.parse() direttamente
// e passando le entità via formattingEntities invece di parseMode:'html'.
import { HTMLParser } from 'telegram/extensions/html';
import { Api } from 'telegram';

// Emoji personalizzate rifiutate da Telegram (pacchetto cancellato o documento non valido), per account MTProto.
// Un ID entra qui SOLO se, tolto dal messaggio, Telegram ha accettato la modifica (classificazione confermata).
// Scadono dopo 24 h (pacchetto ripristinato o classificazione sbagliata) e si azzerano al riavvio.
const SCADENZA_MS = 24 * 60 * 60 * 1000;
const MAX_PER_ACCOUNT = 200;
const MAX_ACCOUNT = 50;            // limite complessivo: al massimo 50 × 200 ID in memoria
const nonValidePerAccount = new Map<string, Map<string, number>>();
let adesso = () => Date.now();

function noteNonValide(account: string): Set<string> {
  const m = nonValidePerAccount.get(account);
  const ora = adesso(); const out = new Set<string>();
  if (!m) return out;
  for (const [id, scade] of m) { if (scade > ora) out.add(id); else m.delete(id); }
  return out;
}
function ricorda(account: string, ids: string[]) {
  let m = nonValidePerAccount.get(account);
  if (!m) {
    if (nonValidePerAccount.size >= MAX_ACCOUNT) nonValidePerAccount.delete(nonValidePerAccount.keys().next().value as string);
    m = new Map(); nonValidePerAccount.set(account, m);
  }
  for (const id of ids) if (m.size < MAX_PER_ACCOUNT || m.has(id)) m.set(id, adesso() + SCADENZA_MS);
}

type Entita = any;
const isCustom = (e: Entita) => e?.className === 'MessageEntityCustomEmoji';
const idDi = (e: Entita) => String(e.documentId);

// Chiede a Telegram i documenti delle emoji del messaggio. Restituisce:
//  - senzaPacchetto: documento restituito ma pacchetto inesistente (stickerset vuoto) → prova positiva, si memorizza;
//  - mancanti: documento non restituito → tolta solo da questo messaggio (può essere un problema temporaneo), non si memorizza.
// Se Telegram non restituisce NESSUN documento la risposta è considerata inaffidabile (null).
async function trovaNonValide(client: any, ids: string[]): Promise<{ senzaPacchetto: string[]; mancanti: string[] } | null> {
  if (!ids.length) return { senzaPacchetto: [], mancanti: [] };
  const docs: any[] = await client.invoke(new Api.messages.GetCustomEmojiDocuments({ documentId: ids as any }));
  const ricevuti = (docs ?? []).filter(d => d?.className === 'Document');
  if (!ricevuti.length) return null;
  const visti = new Set<string>(), senzaPacchetto: string[] = [];
  for (const d of ricevuti) {
    const id = String(d.id); visti.add(id);
    const attr = (d.attributes ?? []).find((a: any) => a?.className === 'DocumentAttributeCustomEmoji');
    const set = attr?.stickerset;
    if (!attr || !set || set.className === 'InputStickerSetEmpty') senzaPacchetto.push(id);
  }
  return { senzaPacchetto, mancanti: ids.filter(id => !visti.has(id)) };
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
  // Le emoji già confermate come non valide restano emoji normali: testo, link e altre formattazioni invariati
  const note = noteNonValide(baseUserId);
  const formattingEntities = tutte.filter((e: Entita) => !(isCustom(e) && note.has(idDi(e))));
  const tolteSubito = tutte.length - formattingEntities.length;
  const preview = htmlText.slice(0, 120).replace(/\n/g, '↵');
  console.log(`[emoji-edit] editMessage chatId=${chatId} msgId=${messageId} htmlLen=${htmlText.length} entities=${formattingEntities.length}${tolteSubito ? ` (tolte ${tolteSubito} emoji non valide note)` : ''} preview="${preview}"`);
  const modifica = (entities: Entita[]) => (client as any).editMessage(chatId, { message: messageId, text: parsedText, formattingEntities: entities });
  try {
    await modifica(formattingEntities);
    console.log(`[emoji-edit] ✅ emoji animate applicate: chatId=${chatId} msgId=${messageId}`);
    return;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (!/DOCUMENT_INVALID/.test(msg)) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg}`);
      return;
    }
    // Un solo tentativo aggiuntivo: individua le emoji non valide e riprova senza di esse, conservando le altre
    let esito: { senzaPacchetto: string[]; mancanti: string[] } | null;
    try {
      esito = await trovaNonValide(client, [...new Set<string>(formattingEntities.filter(isCustom).map(idDi))]);
    } catch (e2: any) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg} — verifica delle emoji non riuscita (${String(e2?.message ?? e2)}), nessun nuovo tentativo`);
      return;
    }
    if (esito === null) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg} — Telegram non ha restituito i documenti delle emoji, nessun nuovo tentativo`);
      return;
    }
    const rotte = [...esito.senzaPacchetto, ...esito.mancanti];
    if (!rotte.length) {
      console.warn(`[emoji-edit] errore edit (non bloccante): ${msg} — nessuna emoji non valida individuata, nessun nuovo tentativo`);
      return;
    }
    const senza = formattingEntities.filter((x: Entita) => !(isCustom(x) && rotte.includes(idDi(x))));
    const restanti = senza.filter(isCustom).length;
    const descr = `senza pacchetto ${esito.senzaPacchetto.join(',') || '-'}, non restituite ${esito.mancanti.join(',') || '-'}`;
    if (!restanti) {
      // nessun'altra emoji animata: un nuovo tentativo lascerebbe il testo identico (Telegram risponderebbe MESSAGE_NOT_MODIFIED)
      console.warn(`[emoji-edit] DOCUMENT_INVALID: emoji non valide (${descr}) — nessun'altra emoji animata nel messaggio, nessun nuovo tentativo (il post resta con le emoji normali)`);
      return;
    }
    console.warn(`[emoji-edit] DOCUMENT_INVALID: emoji non valide (${descr}) — nuovo tentativo senza di esse (${restanti} emoji animate conservate)`);
    try {
      await modifica(senza);
      // Si memorizza SOLO se è stata tolta UNA sola emoji e aveva il pacchetto inesistente: il successo del nuovo tentativo
      // dimostra allora che era proprio lei. Se ne sono state tolte più d'una il successo non prova che fossero tutte rotte:
      // nessuna viene memorizzata (al prossimo messaggio la verifica si ripete).
      if (rotte.length === 1 && esito.senzaPacchetto.length === 1) ricorda(baseUserId, esito.senzaPacchetto);
      else if (rotte.length > 1) console.warn(`[emoji-edit] ${rotte.length} emoji tolte insieme: nessuna memorizzata (non si può sapere quali fossero davvero rotte)`);
      console.log(`[emoji-edit] ✅ emoji animate applicate (senza ${rotte.length} non valide): chatId=${chatId} msgId=${messageId}`);
    } catch (e3: any) {
      // classificazione non confermata: non si memorizza nulla, la prossima modifica riparte da capo
      console.warn(`[emoji-edit] errore edit dopo il nuovo tentativo (non bloccante): ${String(e3?.message ?? e3)}`);
    }
  }
}

// Solo per i test
export const _perTest = {
  noteNonValide, azzera: () => nonValidePerAccount.clear(), account: () => nonValidePerAccount.size,
  orologio: (f: () => number) => { adesso = f; },
};
