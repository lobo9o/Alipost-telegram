// Lavori del Monitor rimandati (database non verificabile, inserimento della bozza non riuscito), conservati su un file locale
// per sopravvivere a un riavvio. Nessuna tabella, nessuna migrazione. Limiti: 300 voci, 3 ore di vita, testo max 4.000 caratteri,
// scrittura atomica (file temporaneo + rename). Una voce per chiave: nessun duplicato.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type TipoSospeso = 'messaggio' | 'bozza';
export interface Sospeso {
  chiave: string; tipo: TipoSospeso; creato: number; prossimo: number; tentativi: number;
  dati: Record<string, any>;     // messaggio: argomenti di processMessage · bozza: profileId, corpo della richiesta, firma del canale
}
export const MAX_VOCI = 300, VITA_MS = 3 * 3600_000, MAX_TESTO = 4000;

export function percorso() { return process.env.MONITOR_SOSPESI_FILE || path.join(process.cwd(), '.dati', 'monitor-sospesi.json'); }

function leggiFile(): Sospeso[] {
  try { const v = JSON.parse(fs.readFileSync(percorso(), 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}
function scriviFile(voci: Sospeso[]) {
  const p = percorso(); fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(voci), { mode: 0o600 }); fs.renameSync(tmp, p);
}
const pulite = (voci: Sospeso[], ora = Date.now()) => voci.filter(v => ora - v.creato < VITA_MS);

/** Aggiunge o aggiorna (stessa chiave = stessa voce). Oltre il limite si scarta la più vecchia (registrato nel log). */
export function salva(v: Omit<Sospeso, 'creato'> & { creato?: number }): void {
  try {
    const ora = Date.now();
    if (typeof v.dati.messageText === 'string' && v.dati.messageText.length > MAX_TESTO) v.dati.messageText = v.dati.messageText.slice(0, MAX_TESTO);
    let voci = pulite(leggiFile(), ora).filter(x => x.chiave !== v.chiave);
    voci.push({ ...v, creato: v.creato ?? ora });
    if (voci.length > MAX_VOCI) { const tolte = voci.length - MAX_VOCI; voci = voci.sort((a, b) => a.creato - b.creato).slice(tolte); console.warn(`[monitor] lavori sospesi oltre il limite: ${tolte} più vecchi scartati`); }
    scriviFile(voci);
  } catch (e: any) { console.warn('[monitor] impossibile salvare il lavoro sospeso:', e?.message); }
}
export function rimuovi(chiave: string): void {
  try { const voci = leggiFile(); const r = voci.filter(x => x.chiave !== chiave); if (r.length !== voci.length) scriviFile(r); } catch {}
}
/** Voci ancora valide (le scadute vengono eliminate dal file). */
export function elenca(): Sospeso[] {
  try { const voci = leggiFile(); const v = pulite(voci); if (v.length !== voci.length) scriviFile(v); return v; } catch { return []; }
}

/** Id deterministico della bozza: stesso profilo, canale, link e giorno → stesso id (nuovi tentativi idempotenti). */
export function idBozza(profileId: string, destChannel: string | null | undefined, urlKey: string, ora = Date.now()): string {
  const giorno = new Date(ora).toISOString().slice(0, 10);
  const h = crypto.createHash('sha256').update(`${profileId}\0${destChannel ?? ''}\0${urlKey}\0${giorno}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 + (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
