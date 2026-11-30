// Gestore centralizzato delle chiamate Amazon Creators API, con priorità e limiti per account.
//
// Limiti DOCUMENTATI da Amazon (Creators API, "API rates"): ogni account parte da 1 richiesta al secondo (TPS) e 8.640 al
// giorno (TPD); crescono con il fatturato generato (fino a 10 TPS). Il valore reale di ogni account non è pubblico: qui è
// CONFIGURABILE (predefinito prudente 1 TPS). Oltre il limite Amazon risponde 429 TooManyRequests.
// Tutto il resto (code, attese massime, tentativi, pause) è una scelta nostra, configurabile.
//
// Priorità: 1 monitor (Monitor Canali) · 2 manuale (ricerca/aggiunta dalla Mini App) · 3 prezzi (controlli prezzo) ·
// 4 fondo (ricerche automatiche, aggiornamento cache). Una richiesta più importante passa davanti a quelle in attesa; una
// richiesta che aspetta da molto "invecchia" e sale di priorità (nessuna attesa infinita).
// Isolamento: ogni account (impronta della credenziale) ha code, ritmo e pause proprie: un 429 di un account non rallenta gli altri.
// Nei log e nelle metriche compaiono solo impronte e numeri, mai credenziali o token.

export type Priorita = 'monitor' | 'manuale' | 'prezzi' | 'fondo';
export const PRIORITA: Priorita[] = ['monitor', 'manuale', 'prezzi', 'fondo'];

export interface Orologio { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void }
export const orologioReale: Orologio = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: t => clearTimeout(t as any) };

export interface EsitoChiamata { status: number; retryAfterS?: number }
export class ErroreGestore extends Error { constructor(public motivo: 'coda-piena' | 'attesa-scaduta' | 'timeout', msg: string) { super(msg); } }

export interface OpzioniGestore {
  tpsPredefinito?: number;                       // per account (documentato: 1 iniziale)
  tpsPerAccount?: Record<string, number>;        // impronta → TPS reale dell'account, se noto
  tpsGlobale?: number;                           // facoltativo: limite complessivo di tutti gli account
  maxInCorsoPerAccount?: number;                 // concorrenza
  limiteCoda?: Partial<Record<Priorita, number>>;
  attesaMaxMs?: Partial<Record<Priorita, number>>;
  timeoutMs?: number;                            // per singola chiamata
  tentativi429?: Partial<Record<Priorita, number>>;   // nuovi tentativi dopo un 429
  tentativiErrore?: Partial<Record<Priorita, number>>;// nuovi tentativi dopo 5xx/timeout
  invecchiamentoMs?: number;                     // attesa oltre la quale una richiesta meno importante è "affamata"
  quotaAffamati?: number;                        // al massimo 1 slot ogni N a una richiesta affamata (predefinito 5)
  orologio?: Orologio;
  casuale?: () => number;
}
const PREDEF = {
  limiteCoda: { monitor: 200, manuale: 50, prezzi: 500, fondo: 300 } as Record<Priorita, number>,
  attesaMaxMs: { monitor: 60_000, manuale: 30_000, prezzi: 15 * 60_000, fondo: 30 * 60_000 } as Record<Priorita, number>,
  tentativi429: { monitor: 2, manuale: 1, prezzi: 0, fondo: 0 } as Record<Priorita, number>,
  tentativiErrore: { monitor: 1, manuale: 1, prezzi: 0, fondo: 0 } as Record<Priorita, number>,
};

interface Lavoro {
  account: string; priorita: Priorita; fn: (signal: AbortSignal) => Promise<EsitoChiamata>;
  entrata: number; tentativi429: number; tentativiErrore: number;
  risolvi: (e: EsitoChiamata) => void; rifiuta: (e: any) => void; timerAttesa?: unknown;
}
interface StatoAccount {
  code: Record<Priorita, Lavoro[]>; inCorso: number; prossimoSlot: number; pausaFondoFino: number; pausaTuttiFino: number;
  consecutivi429: number; timer?: unknown; slotDaUltimoAffamato: number;
}
type Metriche = { inviate: number; ok: number; r429: number; errori: number; scartate: number; scadute: number; attese: number[] };

interface Config {
  tpsPredefinito: number; tpsPerAccount?: Record<string, number>; tpsGlobale?: number; maxInCorsoPerAccount: number;
  limiteCoda: Record<Priorita, number>; attesaMaxMs: Record<Priorita, number>; timeoutMs: number;
  tentativi429: Record<Priorita, number>; tentativiErrore: Record<Priorita, number>; invecchiamentoMs: number; quotaAffamati: number;
  orologio: Orologio; casuale: () => number;
}

export class GestoreAmazon {
  private o: Config;
  private account = new Map<string, StatoAccount>();
  private prossimoGlobale = 0;
  private metr = new Map<string, Metriche>();
  constructor(opz: OpzioniGestore = {}) {
    this.o = {
      tpsPredefinito: opz.tpsPredefinito ?? 1, tpsPerAccount: opz.tpsPerAccount, tpsGlobale: opz.tpsGlobale,
      maxInCorsoPerAccount: opz.maxInCorsoPerAccount ?? 2,
      limiteCoda: { ...PREDEF.limiteCoda, ...opz.limiteCoda }, attesaMaxMs: { ...PREDEF.attesaMaxMs, ...opz.attesaMaxMs },
      timeoutMs: opz.timeoutMs ?? 15_000,
      tentativi429: { ...PREDEF.tentativi429, ...opz.tentativi429 }, tentativiErrore: { ...PREDEF.tentativiErrore, ...opz.tentativiErrore },
      invecchiamentoMs: opz.invecchiamentoMs ?? 90_000, quotaAffamati: opz.quotaAffamati ?? 5, orologio: opz.orologio ?? orologioReale, casuale: opz.casuale ?? Math.random,
    } as Config;
  }

  /** Esegue fn rispettando priorità e limiti dell'account. fn riceve un AbortSignal (timeout) e restituisce status (+ Retry-After). */
  esegui(account: string, priorita: Priorita, fn: (signal: AbortSignal) => Promise<EsitoChiamata>): Promise<EsitoChiamata> {
    const st = this.stato(account);
    const coda = st.code[priorita];
    if (coda.length >= this.o.limiteCoda[priorita]) {
      this.m(account, priorita).scartate++;
      return Promise.reject(new ErroreGestore('coda-piena', `coda ${priorita} piena per l'account ${account}`));
    }
    return new Promise((risolvi, rifiuta) => {
      const l: Lavoro = { account, priorita, fn, entrata: this.o.orologio.now(), tentativi429: 0, tentativiErrore: 0, risolvi, rifiuta };
      l.timerAttesa = this.o.orologio.setTimeout(() => {
        const i = st.code[priorita].indexOf(l);
        if (i >= 0) { st.code[priorita].splice(i, 1); this.m(account, priorita).scadute++; rifiuta(new ErroreGestore('attesa-scaduta', `attesa oltre ${this.o.attesaMaxMs[priorita]} ms (${priorita})`)); }
      }, this.o.attesaMaxMs[priorita]);
      coda.push(l);
      this.pianifica(account);
    });
  }

  /** Metriche per account (solo impronte e numeri). */
  metriche() {
    const out: Record<string, any> = {};
    for (const [k, m] of this.metr) {
      const a = [...m.attese].sort((x, y) => x - y);
      out[k] = { inviate: m.inviate, ok: m.ok, '429': m.r429, errori: m.errori, scartate: m.scartate, scadute: m.scadute,
        attesaMedianaMs: a[Math.floor(a.length / 2)] ?? 0, attesa95Ms: a[Math.floor(a.length * 0.95)] ?? 0, attesaMaxMs: a[a.length - 1] ?? 0 };
    }
    return out;
  }
  inCoda(account?: string): number {
    let n = 0;
    for (const [k, st] of this.account) if (!account || k === account) for (const p of PRIORITA) n += st.code[p].length;
    return n;
  }

  private stato(account: string): StatoAccount {
    let st = this.account.get(account);
    if (!st) { st = { code: { monitor: [], manuale: [], prezzi: [], fondo: [] }, inCorso: 0, prossimoSlot: 0, pausaFondoFino: 0, pausaTuttiFino: 0, consecutivi429: 0, slotDaUltimoAffamato: 0 }; this.account.set(account, st); }
    return st;
  }
  private m(account: string, p: Priorita): Metriche {
    const k = `${account}·${p}`; let m = this.metr.get(k);
    if (!m) { m = { inviate: 0, ok: 0, r429: 0, errori: 0, scartate: 0, scadute: 0, attese: [] }; this.metr.set(k, m); }
    return m;
  }
  private intervallo(account: string) { return 1000 / (this.o.tpsPerAccount?.[account] ?? this.o.tpsPredefinito); }

  // Sceglie il prossimo lavoro: sempre la priorità più alta disponibile; ma se una richiesta meno importante aspetta da più di
  // invecchiamentoMs ("affamata") riceve uno slot ogni quotaAffamati, così nessuna attesa è infinita e il Monitor mantiene
  // comunque almeno (quota−1)/quota delle chiamate anche sotto sovraccarico.
  private scegli(st: StatoAccount, ora: number): Lavoro | null {
    const disponibili = PRIORITA.filter(p => st.code[p].length && !((p === 'prezzi' || p === 'fondo') && ora < st.pausaFondoFino));
    if (!disponibili.length) return null;
    const migliore = st.code[disponibili[0]][0];
    if (st.slotDaUltimoAffamato >= this.o.quotaAffamati - 1) {
      const affamati = disponibili.slice(1).map(p => st.code[p][0]).filter(l => ora - l.entrata >= this.o.invecchiamentoMs)
        .sort((x, y) => x.entrata - y.entrata);
      if (affamati.length) { st.slotDaUltimoAffamato = 0; return affamati[0]; }
    }
    st.slotDaUltimoAffamato++;
    return migliore;
  }

  private pianifica(account: string) {
    const st = this.stato(account);
    if (st.timer !== undefined) return;
    const ora = this.o.orologio.now();
    if (st.inCorso >= this.o.maxInCorsoPerAccount) return;
    const pronto = Math.max(st.prossimoSlot, st.pausaTuttiFino, this.o.tpsGlobale ? this.prossimoGlobale : 0);
    if (pronto > ora) { st.timer = this.o.orologio.setTimeout(() => { st.timer = undefined; this.pianifica(account); }, pronto - ora); return; }
    const l = this.scegli(st, ora);
    if (!l) {
      // tutto in pausa (solo fondo/prezzi durante una pausa): riprova alla fine della pausa
      if (this.inCoda(account) && st.pausaFondoFino > ora) st.timer = this.o.orologio.setTimeout(() => { st.timer = undefined; this.pianifica(account); }, st.pausaFondoFino - ora);
      return;
    }
    st.code[l.priorita].shift();
    this.o.orologio.clearTimeout(l.timerAttesa);
    st.prossimoSlot = ora + this.intervallo(account);
    if (this.o.tpsGlobale) this.prossimoGlobale = ora + 1000 / this.o.tpsGlobale;
    st.inCorso++;
    this.avvia(st, l, ora);
    this.pianifica(account);
  }

  private avvia(st: StatoAccount, l: Lavoro, ora: number) {
    const mm = this.m(l.account, l.priorita);
    if (l.tentativi429 === 0 && l.tentativiErrore === 0) { mm.attese.push(ora - l.entrata); if (mm.attese.length > 2000) mm.attese.shift(); }
    mm.inviate++;
    const ctrl = new AbortController();
    const tmo = this.o.orologio.setTimeout(() => ctrl.abort(new Error('timeout')), this.o.timeoutMs);
    let esito: Promise<EsitoChiamata>;
    try { esito = l.fn(ctrl.signal); } catch (e) { esito = Promise.reject(e); }
    esito.then(r => {
      this.o.orologio.clearTimeout(tmo); st.inCorso--;
      if (r.status === 429) {
        mm.r429++; st.consecutivi429++;
        // Retry-After se presente, altrimenti 1 s × 2^(n−1) (max 60 s) con variazione casuale ±50%
        const base = r.retryAfterS != null ? r.retryAfterS * 1000 : Math.min(60_000, 1000 * 2 ** (st.consecutivi429 - 1));
        const attesa = r.retryAfterS != null ? base : base * (0.5 + this.o.casuale());
        const adesso = this.o.orologio.now();
        st.pausaTuttiFino = Math.max(st.pausaTuttiFino, adesso + attesa);
        st.pausaFondoFino = Math.max(st.pausaFondoFino, adesso + attesa * 4);     // il fondo cede il posto più a lungo
        if (l.tentativi429 < this.o.tentativi429[l.priorita]) { l.tentativi429++; st.code[l.priorita].unshift(l); this.pianifica(l.account); return; }
        l.risolvi(r);
      } else {
        st.consecutivi429 = 0;
        if (r.status >= 500 && l.tentativiErrore < this.o.tentativiErrore[l.priorita]) {
          l.tentativiErrore++; mm.errori++; st.code[l.priorita].unshift(l); this.pianifica(l.account); return;
        }
        if (r.status >= 200 && r.status < 300) mm.ok++; else mm.errori++;
        l.risolvi(r);
      }
      this.pianifica(l.account);
    }, e => {
      this.o.orologio.clearTimeout(tmo); st.inCorso--; mm.errori++;
      const timeout = ctrl.signal.aborted;
      if (l.tentativiErrore < this.o.tentativiErrore[l.priorita]) { l.tentativiErrore++; st.code[l.priorita].unshift(l); this.pianifica(l.account); return; }
      l.rifiuta(timeout ? new ErroreGestore('timeout', `timeout dopo ${this.o.timeoutMs} ms`) : e);
      this.pianifica(l.account);
    });
  }
}
