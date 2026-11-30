// Lavori del Monitor rimandati (database non verificabile, inserimento della bozza non riuscito), conservati su un file locale
// per sopravvivere a un riavvio. Nessuna tabella, nessuna migrazione. Limiti: 300 voci, 3 ore di vita, testo max 4.000 caratteri,
// scrittura atomica (file temporaneo + rename). Una voce per chiave: nessun duplicato.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type TipoSospeso = 'messaggio' | 'bozza' | 'registrazione';
export interface Sospeso {
  chiave: string; tipo: TipoSospeso; creato: number; prossimo: number; tentativi: number;
  dati: Record<string, any>;     // messaggio: argomenti di processMessage · bozza: profileId, corpo della richiesta, firma del canale
}
export const MAX_VOCI = 300, VITA_MS = 3 * 3600_000, MAX_TESTO = 4000;

export function percorso() { return process.env.MONITOR_SOSPESI_FILE || path.join(process.cwd(), '.dati', 'monitor-sospesi.json'); }

function leggiFile(): Sospeso[] {
  let testo: string;
  try { testo = fs.readFileSync(percorso(), 'utf8'); } catch { return []; }   // file assente: nessun lavoro sospeso
  try { const v = JSON.parse(testo); if (Array.isArray(v)) return v; throw new Error('formato'); }
  catch {
    // file danneggiato: conservato a parte per l'analisi (mai cancellato in silenzio), segnalato come perdita
    persi.fileDanneggiato++;
    try { fs.renameSync(percorso(), `${percorso()}.danneggiato-${Date.now()}`); } catch {}
    console.error('[monitor] file dei lavori sospesi danneggiato: copiato da parte, i lavori che conteneva vanno verificati a mano');
    return [];
  }
}
function scriviFile(voci: Sospeso[]) {
  const p = percorso(); fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(voci), { mode: 0o600 }); fs.renameSync(tmp, p);
}
// Contatori dei lavori persi (mai considerati completati): esposti nelle metriche e scritti nel log con la chiave.
export const persi = { scadenza: 0, limite: 0, salvataggio: 0, fileDanneggiato: 0 };
function perdi(tipo: keyof typeof persi, voci: Sospeso[]) {
  persi[tipo] += voci.length;
  for (const v of voci) console.error(`[monitor] LAVORO PERSO (${tipo}): ${v.tipo} ${v.chiave} creato ${new Date(v.creato).toISOString()} tentativi ${v.tentativi}`);
}
const pulite = (voci: Sospeso[], ora = Date.now()) => { const vive = voci.filter(v => ora - v.creato < VITA_MS); if (vive.length < voci.length) perdi('scadenza', voci.filter(v => ora - v.creato >= VITA_MS)); return vive; };

/** Aggiunge o aggiorna (stessa chiave = stessa voce). Oltre il limite si scarta la più vecchia (registrata come persa).
 *  Restituisce false se il file non è scrivibile: il chiamante tiene il lavoro in memoria e lo segnala. */
export function salva(v: Omit<Sospeso, 'creato'> & { creato?: number }): boolean {
  try {
    const ora = Date.now();
    if (typeof v.dati.messageText === 'string' && v.dati.messageText.length > MAX_TESTO) v.dati.messageText = v.dati.messageText.slice(0, MAX_TESTO);
    let voci = pulite(leggiFile(), ora).filter(x => x.chiave !== v.chiave);
    voci.push({ ...v, creato: v.creato ?? ora });
    if (voci.length > MAX_VOCI) { const tolte = voci.length - MAX_VOCI; voci = voci.sort((a, b) => a.creato - b.creato); perdi('limite', voci.slice(0, tolte)); voci = voci.slice(tolte); }
    scriviFile(voci); return true;
  } catch (e: any) { persi.salvataggio++; console.error(`[monitor] lavoro ${v.chiave} NON salvato su disco (${e?.message}): resta solo in memoria`); return false; }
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
