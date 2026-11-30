// Criteri di scadenza configurabili. PREDEFINITI = identici a oggi (api/_priceCheck.ts → valutaPrezzo): nessuna soglia degli
// utenti esistenti cambia da sola. La PROPOSTA va attivata per profilo (impostazione futura in CONFIG → GENERALI).
//
// Oggi:  errore di prezzo → chiuso se prezzo > 1,5 × prezzo pubblicato (20 € → resta aperto fino a 30,01 €)
//        offerta normale  → chiusa se prezzo ≥ 95% del prezzo originale (solo se originale > 1,10 × pubblicato)
//        sempre           → chiusa se prezzo > 3 × prezzo pubblicato
// Proposta: errore chiuso se il prezzo è risalito oltre un margine (25%) O ha recuperato metà della differenza verso il prezzo
//        normale; coupon: tolleranza in più (il prezzo dell'API non include il coupon); conferme: per gli errori servono 2 letture
//        consecutive oltre soglia a ≥ 2 minuti (un picco momentaneo non chiude l'offerta); multiprodotto: si chiude quando
//        tutti (o la maggioranza) dei prodotti sono rientrati.

export interface CriteriScadenza {
  errore: { moltiplicatore: number; margine?: number; recuperoVersoNormale?: number };
  normale: { quotaOriginale: number; originaleMinimo: number };
  fallbackMoltiplicatore: number;
  tolleranzaCoupon: number;            // + quota di tolleranza se il post ha coupon / box coupon / sconto al checkout
  conferme: { errore: number; normale: number; distanzaMinMs: number };
  multi: 'primo' | 'tutti' | 'maggioranza';
}
export const PREDEFINITI: CriteriScadenza = {
  errore: { moltiplicatore: 1.5 }, normale: { quotaOriginale: 0.95, originaleMinimo: 1.10 }, fallbackMoltiplicatore: 3,
  tolleranzaCoupon: 0, conferme: { errore: 1, normale: 1, distanzaMinMs: 0 }, multi: 'primo',
};
export const PROPOSTA_CRITERI: CriteriScadenza = {
  errore: { moltiplicatore: 1.5, margine: 0.25, recuperoVersoNormale: 0.5 }, normale: { quotaOriginale: 0.95, originaleMinimo: 1.10 }, fallbackMoltiplicatore: 3,
  tolleranzaCoupon: 0.15, conferme: { errore: 2, normale: 1, distanzaMinMs: 2 * 60_000 }, multi: 'tutti',
};

export interface Esito { scaduta: boolean; ambiguo?: boolean; motivo?: string }
const conCoupon = (p: any) => !!(p.coupon || p.boxcoupon || p.checkout);

/** Decisione su UNA lettura (nessuno stato). */
export function oltreSoglia(post: any, prezzo: number, c: CriteriScadenza = PREDEFINITI): Esito {
  const pub = Number(post.discountedPrice), orig = Number(post.originalPrice ?? 0);
  if (!(pub > 0) || !(prezzo > 0)) return { scaduta: false, ambiguo: true, motivo: 'prezzo non valido' };
  const tol = conCoupon(post) ? 1 + c.tolleranzaCoupon : 1;
  const errore = String(post.customText ?? '').toUpperCase().includes('ERRORE');
  if (errore) {
    if (prezzo > pub * c.errore.moltiplicatore * tol) return { scaduta: true, motivo: `errore rientrato: ${prezzo} > ${c.errore.moltiplicatore}× ${pub}` };
    if (c.errore.margine != null && prezzo > pub * (1 + c.errore.margine) * tol) return { scaduta: true, motivo: `errore rientrato: ${prezzo} > +${Math.round(c.errore.margine * 100)}% di ${pub}` };
    if (c.errore.recuperoVersoNormale != null && orig > pub * 1.1 && prezzo >= (pub + (orig - pub) * c.errore.recuperoVersoNormale) * tol)
      return { scaduta: true, motivo: `errore rientrato: ${prezzo} oltre metà strada verso ${orig}` };
  } else if (orig > pub * c.normale.originaleMinimo) {
    if (prezzo > orig * c.normale.quotaOriginale * tol) return { scaduta: true, motivo: `offerta scaduta: ${prezzo} ≥ ${Math.round(c.normale.quotaOriginale * 100)}% di ${orig}` };
  }
  if (prezzo > pub * c.fallbackMoltiplicatore * tol) return { scaduta: true, motivo: `prezzo rientrato: ${prezzo} > ${c.fallbackMoltiplicatore}× ${pub}` };
  return { scaduta: false };
}

/** Conferme consecutive (in memoria, limitate): con 1 conferma è identico a oltreSoglia. */
const letture = new Map<string, { n: number; ultima: number }>();
const MAX_LETTURE = 5000;
export function valuta(post: any, prezzo: number, c: CriteriScadenza = PREDEFINITI, ora = Date.now()): Esito {
  const e = oltreSoglia(post, prezzo, c);
  const errore = String(post.customText ?? '').toUpperCase().includes('ERRORE');
  const servono = errore ? c.conferme.errore : c.conferme.normale;
  const k = String(post.id);
  if (!e.scaduta) { letture.delete(k); return e; }
  if (servono <= 1) { letture.delete(k); return e; }
  const s = letture.get(k);
  if (!s) { if (letture.size >= MAX_LETTURE) letture.delete(letture.keys().next().value as string); letture.set(k, { n: 1, ultima: ora }); return { scaduta: false, ambiguo: true, motivo: `1/${servono} conferme: ${e.motivo}` }; }
  if (ora - s.ultima < c.conferme.distanzaMinMs) return { scaduta: false, ambiguo: true, motivo: `conferma troppo vicina (${s.n}/${servono})` };
  s.n++; s.ultima = ora;
  if (s.n >= servono) { letture.delete(k); return e; }
  return { scaduta: false, ambiguo: true, motivo: `${s.n}/${servono} conferme` };
}

/** Multiprodotto: esiti per prodotto → esito del post. */
export function valutaMulti(esiti: Esito[], c: CriteriScadenza = PREDEFINITI): Esito {
  const validi = esiti.filter(e => !e.ambiguo);
  if (!validi.length) return { scaduta: false, ambiguo: true, motivo: 'nessun prezzo affidabile' };
  const scaduti = validi.filter(e => e.scaduta).length;
  if (c.multi === 'primo') return esiti[0] ?? { scaduta: false };
  if (c.multi === 'tutti') return scaduti === esiti.length ? { scaduta: true, motivo: `tutti i ${esiti.length} prodotti rientrati` } : { scaduta: false, motivo: `${scaduti}/${esiti.length} rientrati` };
  return scaduti * 2 > esiti.length ? { scaduta: true, motivo: `${scaduti}/${esiti.length} prodotti rientrati` } : { scaduta: false };
}
export function _dimensioni() { return letture.size; }
