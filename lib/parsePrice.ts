// Lettura dei prezzi scritti come testo (pagine Amazon/AliExpress, stringhe di prezzo).
// Un solo algoritmo per tutti i percorsi, al posto dei parser locali che leggevano "1.099,00" come 1,099.
//
// Regole (valute a 2 decimali come EUR/USD/GBP):
//  - simboli di valuta e testo intorno vengono ignorati; si legge il PRIMO importo della stringa;
//  - gli spazi NON uniscono numeri distinti ("10,99 19,99" non diventa un numero solo); solo lo spazio non
//    separabile seguito da esattamente 3 cifre è un separatore delle migliaia ("1 099,00" → 1099);
//  - con '.' e ',' entrambi presenti, l'ultimo dei due è il separatore decimale e l'altro le migliaia
//    ("1.099,00" → 1099, "1,099.00" → 1099);
//  - con un solo tipo di separatore:
//      gruppi esatti da 3 cifre dopo ogni separatore → migliaia ("1.099" → 1099, "12.345.678" → 12345678,
//      "1,099" → 1099); un prezzo con 3 decimali non esiste in queste valute;
//      altrimenti è il separatore decimale ("9,99" → 9.99, "1099.00" → 1099, "0.5" → 0.5);
//  - restituiscono 0 ("prezzo non leggibile", come i parser precedenti): importi negativi, intervalli
//    ("10,99 - 19,99"), separatori malformati ("1..099", ",99", "1.2.3"), testo senza numeri, valori nulli.
export function parsePriceText(input: unknown): number {
  if (input === null || input === undefined) return 0;
  if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? input : 0;
  // spazio non separabile (anche stretto) fra cifre e un gruppo di 3 cifre = migliaia; gli altri spazi restano
  const raw = String(input).replace(/(\d)[  ](?=\d{3}(?!\d))/g, '$1');
  const m = /\d[\d.,]*/.exec(raw);
  if (!m) return 0;
  const before = raw.slice(0, m.index);
  // segno meno (anche "−" o "–") subito prima del numero, eventualmente dopo la valuta: importo negativo
  if (/[-−–]\s*(?:[€$£]|EUR|USD|US\s*\$)?\s*$/i.test(before)) return 0;
  // separatore iniziale (",99", ".5"): forma malformata
  if (/[.,]$/.test(before)) return 0;
  // intervallo: un secondo importo legato al primo da "-", "–", "a", "to"
  const after = raw.slice(m.index + m[0].length);
  if (/^\s*(?:[€$£]\s*)?(?:[-–—]|a\s|to\s)\s*(?:[€$£]|EUR|US\s*\$)?\s*\d/i.test(after)) return 0;
  const s = m[0].replace(/[.,]$/, ''); // "12," o "12." finali (punteggiatura) non sono decimali
  if (!s || /[.,]{2}/.test(s)) return 0;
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
