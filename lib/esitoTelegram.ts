// Esito di una modifica di un messaggio Telegram, per tenere coerenti database e canale (P1.8, 30/11).
// Non tutti gli errori 4xx sono equivalenti:
//  ok              → modificato
//  gia             → già nello stato richiesto ("message is not modified")
//  temporaneo      → 429, 5xx, rete/timeout, risposta illeggibile (esito incerto: la modifica è idempotente, si riprova)
//  non-disponibile → il messaggio non esiste più o non è più modificabile (cancellato, chat inesistente): niente da aggiornare
//  permessi        → il bot non ha i permessi (rimosso dal canale, diritti insufficienti): il messaggio resta com'è
//  richiesta       → richiesta rifiutata da Telegram (testo/didascalia non valida…): errore nostro, il messaggio resta com'è
export type EsitoTelegram = 'ok' | 'gia' | 'temporaneo' | 'non-disponibile' | 'permessi' | 'richiesta';
export function esitoTelegram(risposta: { ok?: boolean; error_code?: number; description?: string } | null | undefined): EsitoTelegram {
  if (!risposta) return 'temporaneo';
  if (risposta.ok) return 'ok';
  const d = String(risposta.description ?? '').toLowerCase(); const c = Number(risposta.error_code ?? 0);
  if (d.includes('message is not modified')) return 'gia';
  if (c === 429 || c >= 500 || c === 0) return 'temporaneo';
  if (/message to edit not found|message can't be edited|message_id_invalid|chat not found|message to delete not found|peer_id_invalid|channel_private/.test(d)) return 'non-disponibile';
  if (c === 403 || /not enough rights|bot was kicked|have no rights|chat_admin_required|chat_write_forbidden|need administrator/.test(d)) return 'permessi';
  return 'richiesta';
}
/** Il database può registrare la chiusura? Sì se il messaggio è aggiornato o non esiste più; no negli altri casi. */
export const chiusuraRegistrabile = (e: EsitoTelegram) => e === 'ok' || e === 'gia' || e === 'non-disponibile';

// Richieste rifiutate ripetutamente (errore nostro, es. didascalia non valida): dopo 3 tentativi la chiusura viene registrata
// comunque, segnalata come incoerente nel log, per non ripetere il controllo (e le chiamate Amazon) all'infinito.
const rifiuti = new Map<string, number>();
export function decidiChiusura(chiave: string, e: EsitoTelegram): { registra: boolean; nota: string } {
  if (chiusuraRegistrabile(e)) { rifiuti.delete(chiave); return { registra: true, nota: e === 'non-disponibile' ? 'messaggio non più disponibile' : '' }; }
  if (e === 'richiesta') {
    const n = (rifiuti.get(chiave) ?? 0) + 1; if (rifiuti.size > 5000) rifiuti.clear(); rifiuti.set(chiave, n);
    if (n >= 3) { rifiuti.delete(chiave); return { registra: true, nota: 'INCOERENTE: Telegram ha rifiutato la modifica 3 volte, chiusura registrata senza aggiornare il messaggio' }; }
    return { registra: false, nota: `richiesta rifiutata da Telegram (${n}/3)` };
  }
  return { registra: false, nota: e === 'permessi' ? 'permessi insufficienti del bot: messaggio non aggiornato, chiusura non registrata' : 'errore temporaneo: si riprova al giro successivo' };
}
/** Scrittura della chiusura con un nuovo tentativo (Telegram già aggiornato: la riconciliazione al giro dopo è idempotente). */
export async function registraChiusura(scrivi: () => Promise<unknown>, etichetta: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try { await scrivi(); return true; }
    catch (e: any) { console.warn(`[chiusura] ${etichetta}: scrittura nel database non riuscita (${e?.message}) — tentativo ${i + 1}/2`); await new Promise(r => setTimeout(r, 1000)); }
  }
  console.error(`[chiusura] ${etichetta}: messaggio aggiornato su Telegram ma NON registrato nel database: il prossimo controllo lo riconcilierà (modifica idempotente)`);
  return false;
}
export function _azzeraRifiuti() { rifiuti.clear(); }
