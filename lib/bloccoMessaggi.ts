// Un solo intervento alla volta sullo stesso messaggio pubblicato (chiusura dal ciclo prezzi, price-watch, aggiornamento delle
// 09:00, modifica manuale): chi trova il messaggio occupato salta il giro. Per processo; voci rilasciate sempre (finally);
// limite di sicurezza 10.000 voci.
const occupati = new Map<string, number>();
export function provaBloccare(id: string): boolean {
  const k = String(id); if (occupati.has(k)) return false;
  if (occupati.size >= 10_000) return false;
  occupati.set(k, Date.now()); return true;
}
export function sblocca(id: string) { occupati.delete(String(id)); }
export async function conMessaggio<T>(id: string, fn: () => Promise<T>): Promise<T | null> {
  if (!provaBloccare(id)) return null;
  try { return await fn(); } finally { sblocca(id); }
}
/** Chiave del messaggio Telegram reale (chat + messaggio); se mancano, l'id del post. */
export const chiaveMessaggio = (chat: unknown, messaggio: unknown, idPost?: unknown) =>
  chat != null && chat !== '' && messaggio != null && Number(messaggio) > 0 ? `${chat}:${messaggio}` : `post:${idPost}`;
export function _occupati() { return occupati.size; }
