// Lettura dei prezzi scritti come testo (pagine Amazon/AliExpress, stringhe di prezzo).
// Un solo algoritmo per tutti i percorsi, al posto dei parser locali che leggevano "1.099,00" come 1,099.
//
// Regole (valute a 2 decimali come EUR/USD/GBP):
//  - simboli di valuta, spazi (anche non separabili) e testo intorno vengono ignorati;
//  - con '.' e ',' entrambi presenti, l'ultimo dei due è il separatore decimale e l'altro le migliaia
//    ("1.099,00" → 1099, "1,099.00" → 1099);
//  - con un solo tipo di separatore:
//      gruppi esatti da 3 cifre dopo ogni separatore → migliaia ("1.099" → 1099, "12.345.678" → 12345678,
//      "1,099" → 1099); un prezzo con 3 decimali non esiste in queste valute;
//      altrimenti è il separatore decimale ("9,99" → 9.99, "1099.00" → 1099, "0.5" → 0.5);
//  - qualsiasi altra forma (più separatori decimali, cifre mancanti, testo non numerico) → 0.
// Il risultato 0 significa "prezzo non leggibile", come nei parser precedenti.
export function parsePriceText(input: unknown): number {
  if (input === null || input === undefined) return 0;
  if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? input : 0;
  const raw = String(input);
  // Isola il primo numero con separatori (cifre, '.' e ',') — es. "€ 1.099,00", "1.099,00 €", "US $12.99"
  const m = raw.replace(/[  \s]/g, '').match(/\d[\d.,]*/);
  if (!m) return 0;
  let s = m[0].replace(/[.,]+$/, ''); // "12," o "12." finali (punteggiatura) non sono decimali
  if (!s) return 0;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let num: number;
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? '.' : ',';
    const thou = dec === '.' ? ',' : '.';
    const [intPart, decPart, ...extra] = s.split(dec);
    if (extra.length || !/^\d{1,2}$/.test(decPart ?? '')) return 0;
    if (!new RegExp(`^\\d{1,3}(\\${thou}\\d{3})*$`).test(intPart)) return 0;
    num = parseFloat(intPart.split(thou).join('') + '.' + decPart);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ',';
    if (new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`).test(s)) {
      num = parseFloat(s.split(sep).join(''));
    } else {
      const parts = s.split(sep);
      if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d{1,2}$/.test(parts[1])) return 0;
      num = parseFloat(parts[0] + '.' + parts[1]);
    }
  } else {
    num = parseFloat(s);
  }
  return Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : 0;
}
