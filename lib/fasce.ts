// Fasce orarie in ora italiana (Europe/Rome, ora solare e legale automatiche).
// Correzione approvata il 02/12 per D2: il formato 'en-US' con hour12:false restituiva l'ora "24" fra le 00:00 e le 00:59, quindi in
// quell'ora ogni profilo risultava fuori fascia; le fasce che attraversano la mezzanotte (es. 08:00–02:00) non erano gestite.

/** Minuti dalla mezzanotte, ora italiana (0–1439). */
export function minutiRoma(d: Date = new Date()): number {
  const parti = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Rome' }).formatToParts(d);
  const h = parseInt(parti.find(p => p.type === 'hour')?.value ?? '0', 10) % 24;   // % 24: difesa contro qualsiasi ICU che restituisca "24"
  const m = parseInt(parti.find(p => p.type === 'minute')?.value ?? '0', 10);
  return h * 60 + m;
}

/** "HH:MM" → minuti dalla mezzanotte (stessa regola di prima: valori mancanti = 0). */
export function minutiDa(t: string): number {
  const [h, m] = String(t ?? '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/**
 * true se `minuti` è nella fascia [inizio, fine).
 *  · inizio < fine: fascia nello stesso giorno (comportamento di sempre);
 *  · inizio > fine: fascia che attraversa la mezzanotte (es. 08:00–02:00: dalle 08:00 alle 23:59 e dalle 00:00 alle 01:59);
 *  · inizio = fine: semantica esistente invariata (mai in fascia).
 */
export function inFascia(minuti: number, inizio: string, fine: string): boolean {
  const i = minutiDa(inizio), f = minutiDa(fine);
  if (i < f) return minuti >= i && minuti < f;
  if (i > f) return minuti >= i || minuti < f;
  return false;
}
