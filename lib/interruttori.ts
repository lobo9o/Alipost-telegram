// Interruttori delle funzioni sperimentali (P2.8, 30/11). Spenti per impostazione predefinita (eccetto CANALI_PROTEZIONE, attiva dal pacchetto 3): con nessuna variabile
// impostata il comportamento è quello di produzione. Questo modulo NON cambia la logica dei singoli moduli (che applicano già
// le proprie dipendenze): ne dà una vista unica, segnala le combinazioni incompatibili e la registra all'avvio.
// Nessuna modifica al .env di produzione: i valori si impostano solo con un'autorizzazione separata.
import { gestoreAttivo, cacheTokenAttiva } from './amazonToken.js';
import { frequenzaAdattivaAttiva } from './pianificaControlli.js';

const acceso = (v: string | undefined) => ['on', '1', 'true', 'si', 'sì'].includes(String(v ?? '').trim().toLowerCase());
export interface StatoInterruttore { nome: string; variabile: string; richiesto: boolean; effettivo: boolean; dipende: string[]; nota?: string }

/** Stato richiesto (variabili d'ambiente) ed effettivo (dopo le dipendenze). */
export function statoInterruttori(env: Record<string, string | undefined> = process.env): StatoInterruttore[] {
  const g = acceso(env.AMAZON_GESTORE);
  const out: StatoInterruttore[] = [
    { nome: 'Gestore centralizzato API Amazon', variabile: 'AMAZON_GESTORE', richiesto: g, effettivo: env === process.env ? gestoreAttivo() : g, dipende: [] },
    { nome: 'Cache token Amazon', variabile: 'AMAZON_TOKEN_CACHE', richiesto: acceso(env.AMAZON_TOKEN_CACHE), effettivo: env === process.env ? cacheTokenAttiva() : acceso(env.AMAZON_TOKEN_CACHE) && g, dipende: ['AMAZON_GESTORE'] },
    { nome: 'Raggruppamento ASIN (GetItems fino a 10)', variabile: 'AMAZON_RAGGRUPPA', richiesto: acceso(env.AMAZON_RAGGRUPPA), effettivo: acceso(env.AMAZON_RAGGRUPPA) && g, dipende: ['AMAZON_GESTORE'] },
    { nome: 'Frequenza adattiva dei controlli', variabile: 'PREZZI_FREQUENZA_ADATTIVA', richiesto: acceso(env.PREZZI_FREQUENZA_ADATTIVA), effettivo: env === process.env ? frequenzaAdattivaAttiva() : acceso(env.PREZZI_FREQUENZA_ADATTIVA), dipende: ['migrazione next_check_at'], nota: 'senza la colonna next_check_at resta il ciclo attuale' },
    { nome: 'Protezione canali (canali non configurati esclusi da lavori e controlli)', variabile: 'CANALI_PROTEZIONE', richiesto: String(env.CANALI_PROTEZIONE ?? 'on').toLowerCase() !== 'off', effettivo: String(env.CANALI_PROTEZIONE ?? 'on').toLowerCase() !== 'off', dipende: [], nota: 'ATTIVA per impostazione predefinita (fix/canali-rimossi); CANALI_PROTEZIONE=off = comportamento di produzione' },
    { nome: 'Nuovo controllo coupon (pacchetto 4)', variabile: 'PREZZI_CONTROLLO_COUPON', richiesto: acceso(env.PREZZI_CONTROLLO_COUPON), effettivo: acceso(env.PREZZI_CONTROLLO_COUPON), dipende: ['migrazione coupon_info'], nota: 'predisposto: attivo solo dove il pacchetto 4 lo legge' },
    { nome: 'Controllo individuale multiprodotto (pacchetto 4)', variabile: 'PREZZI_MULTI_INDIVIDUALE', richiesto: acceso(env.PREZZI_MULTI_INDIVIDUALE), effettivo: acceso(env.PREZZI_MULTI_INDIVIDUALE), dipende: [], nota: 'predisposto: attivo solo dove il pacchetto 4 lo legge' },
  ];
  for (const i of out) if (i.richiesto && !i.effettivo) i.nota = `richiesto ma INATTIVO: dipende da ${i.dipende.join(', ')}`;
  return out;
}
export const interruttoreAttivo = (variabile: string) => statoInterruttori().find(i => i.variabile === variabile)?.effettivo ?? false;
/** Combinazioni incompatibili (richiesto senza la dipendenza): avviso, mai un'attivazione parziale. */
export const incompatibili = (env: Record<string, string | undefined> = process.env) =>
  statoInterruttori(env).filter(i => i.richiesto && !i.effettivo && i.dipende.some(d => d.startsWith('AMAZON_')));
export function registraInterruttori() {
  const s = statoInterruttori();
  console.log(`[interruttori] ${s.map(i => `${i.variabile}=${i.effettivo ? 'ON' : 'off'}`).join(' · ')}`);
  for (const i of incompatibili()) console.warn(`[interruttori] ${i.variabile} ${i.nota}`);
}
