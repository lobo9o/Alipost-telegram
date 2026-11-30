// Gestore centralizzato delle chiamate Amazon Creators API, con priorità e limiti per account.
//
// Limiti DOCUMENTATI da Amazon (Creators API, "API rates"): ogni account parte da 1 richiesta al secondo (TPS) e 8.640 al
// giorno (TPD); crescono con il fatturato generato (fino a 10 TPS). Il valore reale di ogni account non è pubblico: qui è
// CONFIGURABILE (predefinito prudente 1 TPS). Oltre il limite Amazon risponde 429 TooManyRequests.
// Tutto il resto (code, attese massime, tentativi, pause) è una scelta nostra, configurabile.
//
// Priorità: 1 monitor (Monitor Canali) · 2 errore (controlli degli errori di prezzo appena pubblicati) · 3 manuale (ricerca
// dalla Mini App) · 4 recente (controlli delle offerte normali recenti) · 5 vecchio (controlli dei vecchi post) · 6 fondo
// (ricerca automatica, aggiornamento cache). 'prezzi' è accettato come sinonimo di 'recente' (compatibilità).
// Una richiesta più importante passa davanti; una richiesta ferma da troppo riceve una quota di slot (nessuna attesa infinita).
// Isolamento: ogni account (impronta della credenziale) ha code, ritmo e pause proprie: un 429 di un account non rallenta gli altri.
// Nei log e nelle metriche compaiono solo impronte e numeri, mai credenziali o token.

export type Priorita = 'monitor' | 'errore' | 'manuale' | 'recente' | 'vecchio' | 'fondo';
export type PrioritaRichiesta = Priorita | 'prezzi';
export const PRIORITA: Priorita[] = ['monitor', 'errore', 'manuale', 'recente', 'vecchio', 'fondo'];
const normalizza = (p: PrioritaRichiesta): Priorita => (p === 'prezzi' ? 'recente' : p);
/** Livelli che cedono il posto più a lungo dopo un 429 (non Monitor, errori di prezzo, ricerca manuale). */
const CEDONO: Priorita[] = ['recente', 'vecchio', 'fondo'];

export interface Orologio { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void }
export const orologioReale: Orologio = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: t => clearTimeout(t as any) };

/** Retry-After: secondi ("120") o data HTTP ("Wed, 21 Oct 2026 07:28:00 GMT"). Restituisce secondi >= 0 o undefined. */
export function leggiRetryAfter(v: string | null | undefined, ora = Date.now()): number | undefined {
  if (v == null || String(v).trim() === '') return undefined;
  const t = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const d = Date.parse(t);
  return Number.isFinite(d) ? Math.max(0, (d - ora) / 1000) : undefined;
}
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
  maxZombiePerAccount?: number;                  // richieste scadute (timeout) ma non ancora terminate davvero: oltre, niente nuovi invii
  zombieAvvisoMs?: number;                       // dopo quanto una richiesta scaduta ancora viva viene segnalata nel log (continua a contare)
  tpdPredefinito?: number;                       // limite giornaliero per account (documentato: 8.640 iniziale); assente = nessuno
  tpdPerAccount?: Record<string, number>;
  riservaTpd?: number;                           // quota del TPD riservata a Monitor, errori di prezzo e ricerca manuale (predefinito 0,1)
  gruppoQuota?: (account: string) => string;     // credenziali che condividono la stessa quota Amazon → stesso gruppo
  usoIniziale?: (account: string) => number;     // invii già da considerare usati quando un gruppo compare la prima volta (es. conteggio perso)
  tentativi429?: Partial<Record<Priorita, number>>;   // nuovi tentativi dopo un 429
  tentativiErrore?: Partial<Record<Priorita, number>>;// nuovi tentativi dopo 5xx/timeout
  invecchiamentoMs?: number;                     // attesa oltre la quale una richiesta meno importante è "affamata"
  quotaAffamati?: number;                        // al massimo 1 slot ogni N a una richiesta affamata (predefinito 5)
  orologio?: Orologio;
  casuale?: () => number;
}
const PREDEF = {
  limiteCoda: { monitor: 200, errore: 200, manuale: 50, recente: 500, vecchio: 1000, fondo: 300 } as Record<Priorita, number>,
  attesaMaxMs: { monitor: 60_000, errore: 120_000, manuale: 30_000, recente: 15 * 60_000, vecchio: 30 * 60_000, fondo: 30 * 60_000 } as Record<Priorita, number>,
  tentativi429: { monitor: 2, errore: 1, manuale: 1, recente: 0, vecchio: 0, fondo: 0 } as Record<Priorita, number>,
  tentativiErrore: { monitor: 1, errore: 1, manuale: 1, recente: 0, vecchio: 0, fondo: 0 } as Record<Priorita, number>,
};

interface Lavoro {
  account: string; priorita: Priorita; fn: (signal: AbortSignal) => Promise<EsitoChiamata>;
  entrata: number; tentativi429: number; tentativiErrore: number; concluso?: boolean; scadutoInCorso?: boolean;
  risolvi: (e: EsitoChiamata) => void; rifiuta: (e: any) => void; timerAttesa?: unknown;
}
interface StatoAccount {
  code: Record<Priorita, Lavoro[]>; inCorso: number; prossimoSlot: number; pausaFondoFino: number; pausaTuttiFino: number;
  consecutivi429: number; timer?: unknown; slotDaUltimoAffamato: number; ultimoUso: number; zombie: number;
  minuti: Int32Array; minutoBase: number;
  timerBloccato?: boolean;   // timer di attesa per pausa/TPD (non di ritmo): un nuovo lavoro più importante lo annulla   // invii negli ultimi 1.440 minuti (finestra mobile di 24 h, memoria costante)
}
type Metriche = { inviate: number; ok: number; r429: number; errori: number; scartate: number; scadute: number; zombieLunghi: number; attese: number[] };

interface Config {
  tpsPredefinito: number; tpsPerAccount?: Record<string, number>; tpsGlobale?: number; maxInCorsoPerAccount: number;
  limiteCoda: Record<Priorita, number>; attesaMaxMs: Record<Priorita, number>; timeoutMs: number;
  tentativi429: Record<Priorita, number>; tentativiErrore: Record<Priorita, number>; invecchiamentoMs: number; quotaAffamati: number;
  orologio: Orologio; casuale: () => number;
  maxZombiePerAccount: number; zombieAvvisoMs: number; tpdPredefinito?: number; tpdPerAccount?: Record<string, number>; riservaTpd: number;
  gruppoQuota: (account: string) => string;
  usoIniziale?: (account: string) => number;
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
      maxZombiePerAccount: opz.maxZombiePerAccount ?? 2, zombieAvvisoMs: opz.zombieAvvisoMs ?? 10 * 60_000,
      tpdPredefinito: opz.tpdPredefinito, tpdPerAccount: opz.tpdPerAccount, riservaTpd: opz.riservaTpd ?? 0.1,
      gruppoQuota: opz.gruppoQuota ?? ((a: string) => a), usoIniziale: opz.usoIniziale,
    } as Config;
  }

  /** Esegue fn rispettando priorità e limiti dell'account. fn riceve un AbortSignal (timeout) e restituisce status (+ Retry-After). */
  esegui(account: string, prioritaRichiesta: PrioritaRichiesta, fn: (signal: AbortSignal) => Promise<EsitoChiamata>): Promise<EsitoChiamata> {
    const priorita = normalizza(prioritaRichiesta);
    account = this.o.gruppoQuota(account);   // stessa quota Amazon = stesse code e stesso ritmo
    const st = this.stato(account); st.ultimoUso = this.o.orologio.now();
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
      // in attesa solo per una pausa dei livelli bassi o per il TPD: un lavoro che può partire subito non deve aspettare quel timer
      if (st.timer !== undefined && st.timerBloccato) { this.o.orologio.clearTimeout(st.timer); st.timer = undefined; st.timerBloccato = false; }
      this.pianifica(account);
    });
  }

  /** Metriche per account (solo impronte e numeri). */
  metriche() {
    const out: Record<string, any> = {};
    for (const [k, m] of this.metr) {
      const a = [...m.attese].sort((x, y) => x - y);
      out[k] = { inviate: m.inviate, ok: m.ok, '429': m.r429, errori: m.errori, scartate: m.scartate, scadute: m.scadute,
        zombieLunghi: m.zombieLunghi, attesaMedianaMs: a[Math.floor(a.length / 2)] ?? 0, attesa95Ms: a[Math.floor(a.length * 0.95)] ?? 0, attesaMaxMs: a[a.length - 1] ?? 0 };
    }
    return out;
  }
  inCoda(account?: string): number {
    let n = 0;
    for (const [k, st] of this.account) if (!account || k === account) for (const p of PRIORITA) n += st.code[p].length;
    return n;
  }

  /** Dimensioni interne (per i test di memoria). */
  dimensioni() { let metriche = 0; for (const m of this.metr.values()) metriche += m.attese.length; return { account: this.account.size, chiaviMetriche: this.metr.size, campioniAttesa: metriche }; }

  private stato(account: string): StatoAccount {
    let st = this.account.get(account);
    if (!st) {
      this.pulisci();
      st = { code: { monitor: [], errore: [], manuale: [], recente: [], vecchio: [], fondo: [] }, inCorso: 0, prossimoSlot: 0, pausaFondoFino: 0, pausaTuttiFino: 0, consecutivi429: 0, slotDaUltimoAffamato: 0, ultimoUso: this.o.orologio.now(), zombie: 0, minuti: new Int32Array(1440), minutoBase: Math.floor(this.o.orologio.now() / 60_000) };
      this.account.set(account, st);
      const u = this.o.usoIniziale?.(account) ?? 0; if (u > 0) st.minuti[st.minutoBase % 1440] += Math.ceil(u);
    }
    return st;
  }
  // Account inattivi da oltre 1 h (code vuote, nulla in corso, nessun timer) e loro metriche: rimossi. Massimo MAX_ACCOUNT stati.
  private pulisci() {
    const ora = this.o.orologio.now();
    for (const [k, st] of this.account) {
      const vuoto = st.inCorso === 0 && st.zombie === 0 && st.timer === undefined && PRIORITA.every(p => !st.code[p].length) && (!this.tpd(k) || this.usatiOggi(st) === 0);
      if (vuoto && (ora - st.ultimoUso > 3600_000 || this.account.size >= GestoreAmazon.MAX_ACCOUNT)) {
        this.account.delete(k); for (const p of PRIORITA) this.metr.delete(`${k}·${p}`);
      }
    }
  }
  static MAX_ACCOUNT = 200;
  private m(account: string, p: Priorita): Metriche {
    const k = `${account}·${p}`; let m = this.metr.get(k);
    if (!m) { m = { inviate: 0, ok: 0, r429: 0, errori: 0, scartate: 0, scadute: 0, zombieLunghi: 0, attese: [] }; this.metr.set(k, m); }
    return m;
  }
  private tpd(account: string) { return this.o.tpdPerAccount?.[account] ?? this.o.tpdPredefinito; }
  private allinea(st: StatoAccount, ora: number) {
    const m = Math.floor(ora / 60_000); const passati = m - st.minutoBase;
    if (passati <= 0) return;
    if (passati >= 1440) st.minuti.fill(0); else for (let i = 1; i <= passati; i++) st.minuti[(st.minutoBase + i) % 1440] = 0;
    st.minutoBase = m;
  }
  private contaInvio(st: StatoAccount, ora: number) { this.allinea(st, ora); st.minuti[st.minutoBase % 1440]++; }
  /** Invii nelle ultime 24 h (finestra mobile). */
  private usatiOggi(st: StatoAccount) { this.allinea(st, this.o.orologio.now()); let n = 0; for (let i = 0; i < 1440; i++) n += st.minuti[i]; return n; }
  /** Richieste scadute ancora vive per account (metriche). */
  zombie(account: string) { return this.account.get(this.o.gruppoQuota(account))?.zombie ?? 0; }
  /** Conteggi TPD da salvare (es. su file ogni minuto e all'arresto): sopravvivono a un riavvio del bot o del Raspberry. */
  istantaneaQuote(): Record<string, { minutoBase: number; minuti: number[] }> {
    const out: Record<string, { minutoBase: number; minuti: number[] }> = {};
    for (const [k, st] of this.account) { this.allinea(st, this.o.orologio.now()); if (st.minuti.some(x => x > 0)) out[k] = { minutoBase: st.minutoBase, minuti: Array.from(st.minuti) }; }
    return out;
  }
  /** Aggiunge n invii al minuto corrente di un gruppo (margine per gli invii non salvati prima di un arresto improvviso). */
  aggiungiUsati(account: string, n: number) { const st = this.stato(this.o.gruppoQuota(account)); this.allinea(st, this.o.orologio.now()); st.minuti[st.minutoBase % 1440] += Math.max(0, Math.ceil(n)); }
  /** Ripristino all'avvio: i minuti più vecchi di 24 h vengono scartati automaticamente. */
  ripristinaQuote(q: Record<string, { minutoBase: number; minuti: number[] }>) {
    for (const [k, v] of Object.entries(q ?? {})) {
      if (!v || !Array.isArray(v.minuti) || v.minuti.length !== 1440 || !Number.isFinite(v.minutoBase)) continue;
      const st = this.stato(k); st.minuti = Int32Array.from(v.minuti.map(x => Math.max(0, Math.floor(Number(x) || 0)))); st.minutoBase = v.minutoBase;
      this.allinea(st, this.o.orologio.now());
    }
  }
  /** Invii nelle ultime 24 h per account o gruppo di quota (metriche). */
  usati24h(account: string) { const st = this.account.get(this.o.gruppoQuota(account)); return st ? this.usatiOggi(st) : 0; }
    private intervallo(account: string) { return 1000 / (this.o.tpsPerAccount?.[account] ?? this.o.tpsPredefinito); }

  // Sceglie il prossimo lavoro: sempre la priorità più alta disponibile; ma se una richiesta meno importante aspetta da più di
  // invecchiamentoMs ("affamata") riceve uno slot ogni quotaAffamati, così nessuna attesa è infinita e il Monitor mantiene
  // comunque almeno (quota−1)/quota delle chiamate anche sotto sovraccarico.
  private scegli(st: StatoAccount, ora: number, account: string): Lavoro | null {
    // TPD: oltre (1 - riserva) del limite giornaliero solo Monitor, errori di prezzo e ricerca manuale; al 100% nessuno.
    const tpd = this.tpd(account); const usati = tpd ? this.usatiOggi(st) : 0;
    if (tpd && usati >= tpd) return null;
    const soloRiserva = !!tpd && usati >= tpd * (1 - this.o.riservaTpd);
    const disponibili = PRIORITA.filter(p => st.code[p].length && !(CEDONO.includes(p) && (ora < st.pausaFondoFino || soloRiserva)));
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
    if (st.zombie >= this.o.maxZombiePerAccount) return;   // richieste scadute ancora vive: nessun accumulo (riparte quando terminano)
    if (!PRIORITA.some(p => st.code[p].length)) return;   // nessun lavoro: nessun timer inutile
    const pronto = Math.max(st.prossimoSlot, st.pausaTuttiFino, this.o.tpsGlobale ? this.prossimoGlobale : 0);
    if (pronto > ora) { st.timer = this.o.orologio.setTimeout(() => { st.timer = undefined; this.pianifica(account); }, pronto - ora); return; }
    const l = this.scegli(st, ora, account);
    if (!l) {
      // tutto in pausa (livelli che cedono il posto) o TPD esaurito: riprova alla fine della pausa / al minuto successivo
      if (this.inCoda(account)) {
        const quando = st.pausaFondoFino > ora ? st.pausaFondoFino - ora : 60_000 - (ora % 60_000);
        st.timerBloccato = true;
        st.timer = this.o.orologio.setTimeout(() => { st.timer = undefined; st.timerBloccato = false; this.pianifica(account); }, quando);
      }
      return;
    }
    st.code[l.priorita].shift();
    this.o.orologio.clearTimeout(l.timerAttesa);
    st.prossimoSlot = ora + this.intervallo(account);
    this.contaInvio(st, ora);
    if (this.o.tpsGlobale) this.prossimoGlobale = ora + 1000 / this.o.tpsGlobale;
    st.inCorso++;
    this.avvia(st, l, ora);
    this.pianifica(account);
  }

  private rimetti(st: StatoAccount, l: Lavoro) {
    // ritentativo: torna in testa alla sua coda con una nuova attesa massima (mai bloccato per sempre)
    l.concluso = false;
    l.timerAttesa = this.o.orologio.setTimeout(() => {
      const i = st.code[l.priorita].indexOf(l);
      if (i >= 0) { st.code[l.priorita].splice(i, 1); this.m(l.account, l.priorita).scadute++; l.rifiuta(new ErroreGestore('attesa-scaduta', `ritentativo oltre ${this.o.attesaMaxMs[l.priorita]} ms (${l.priorita})`)); }
    }, this.o.attesaMaxMs[l.priorita]);
    st.code[l.priorita].unshift(l); this.pianifica(l.account);
  }

  private avvia(st: StatoAccount, l: Lavoro, ora: number) {
    const mm = this.m(l.account, l.priorita);
    if (l.tentativi429 === 0 && l.tentativiErrore === 0) { mm.attese.push(ora - l.entrata); if (mm.attese.length > 2000) mm.attese.splice(0, mm.attese.length - 2000); }
    mm.inviate++;
    const ctrl = new AbortController();
    // Fine del lavoro: una sola volta (risposta, errore o timeout). Il timeout libera lo slot anche se fn ignora il segnale:
    // l'esito arrivato dopo viene ignorato.
    const chiudi = () => { if (l.concluso) return false; l.concluso = true; this.o.orologio.clearTimeout(tmo); st.inCorso--; st.ultimoUso = this.o.orologio.now(); return true; };
    const errore = (e: any, timeout: boolean) => {
      mm.errori++;
      if (l.tentativiErrore < this.o.tentativiErrore[l.priorita]) { l.tentativiErrore++; this.rimetti(st, l); return; }
      l.rifiuta(timeout ? new ErroreGestore('timeout', `timeout dopo ${this.o.timeoutMs} ms`) : e);
      this.pianifica(l.account);
    };
    let tmoZombie: unknown;
    // Una richiesta scaduta conta finché non termina DAVVERO (nessuna scadenza automatica): niente accumulo di richieste reali.
    const fineZombie = () => { if (!l.scadutoInCorso) return; l.scadutoInCorso = false; this.o.orologio.clearTimeout(tmoZombie); st.zombie--; this.pianifica(l.account); };
    const tmo = this.o.orologio.setTimeout(() => {
      ctrl.abort(new Error('timeout'));
      if (!chiudi()) return;
      // la richiesta può essere ancora davvero in corso (fn che ignora il segnale): conta come "zombie" finché non termina
      l.scadutoInCorso = true; st.zombie++;
      tmoZombie = this.o.orologio.setTimeout(() => { mm.zombieLunghi++; console.warn(`[amazon-gestore] ${l.account}: richiesta scaduta ancora in corso da oltre ${Math.round(this.o.zombieAvvisoMs / 60_000)} min (continua a contare; nuovi invii fermi se ${this.o.maxZombiePerAccount})`); }, this.o.zombieAvvisoMs);
      errore(null, true);
    }, this.o.timeoutMs);
    let esito: Promise<EsitoChiamata>;
    try { esito = l.fn(ctrl.signal); } catch (e) { esito = Promise.reject(e); }
    esito.then(r => {
      if (!chiudi()) { fineZombie(); return; }
      if (r.status === 429) {
        mm.r429++; st.consecutivi429++;
        // Retry-After se presente, altrimenti 1 s × 2^(n−1) (max 60 s) con variazione casuale ±50%
        const base = r.retryAfterS != null ? r.retryAfterS * 1000 : Math.min(60_000, 1000 * 2 ** (st.consecutivi429 - 1));
        const attesa = r.retryAfterS != null ? base : base * (0.5 + this.o.casuale());
        const adesso = this.o.orologio.now();
        st.pausaTuttiFino = Math.max(st.pausaTuttiFino, adesso + attesa);
        st.pausaFondoFino = Math.max(st.pausaFondoFino, adesso + attesa * 4);     // i livelli bassi cedono il posto più a lungo
        if (l.tentativi429 < this.o.tentativi429[l.priorita]) { l.tentativi429++; this.rimetti(st, l); return; }
        l.risolvi(r);
      } else {
        st.consecutivi429 = 0;
        if (r.status >= 500 && l.tentativiErrore < this.o.tentativiErrore[l.priorita]) {
          l.tentativiErrore++; mm.errori++; this.rimetti(st, l); return;
        }
        if (r.status >= 200 && r.status < 300) mm.ok++; else mm.errori++;
        l.risolvi(r);
      }
      this.pianifica(l.account);
    }, e => { if (chiudi()) errore(e, ctrl.signal.aborted); else fineZombie(); });
  }
}
