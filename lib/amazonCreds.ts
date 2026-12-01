// Risoluzione centralizzata delle credenziali Amazon Creators API.
//
// Regola (confermata dall'utente il 2026-11-19):
//  - ogni utente è identificato dal suo ID Telegram; il profilo MASTER è la riga `settings`
//    con user_id senza ':' (es. "54225500", o "54225500_dev" per l'istanza dev);
//  - i canali secondari sono profili "ID:canale" e EREDITANO le credenziali del master;
//  - DECISIONE DEFINITIVA (01/12/2026): NESSUN ripiego sulle credenziali generali del bot (.env). Ogni utente usa SOLO le
//    proprie credenziali; senza credenziali personali complete (ID, Secret, Partner Tag) nessuna richiesta Amazon per suo conto;
//    credenziali errate, scadute o oltre quota non vengono MAI sostituite con quelle di un altro utente o del bot;
//  - il Partner Tag affiliato dei link resta una configurazione separata per profilo.
//
// Garanzie:
//  - Credential ID e Secret arrivano SEMPRE in coppia dalla stessa fonte (master oppure .env):
//    mai l'ID di una fonte con il secret di un'altra.
//  - `apiPartnerTag` (usato solo nel corpo delle richieste API) appartiene alla stessa fonte
//    delle credenziali: tag del master con le credenziali del master, tag .env con quelle .env.
//    È la stessa combinazione che il master usa già oggi per i propri controlli.
//  - Le credenziali eventualmente rimaste su un profilo secondario vengono ignorate: il salvataggio
//    le scarta già (api/settings stripSharedCreds), quindi non possono essere configurate lì.

import sql from './db.js';

export type AmazonCredSource = 'master';

export interface AmazonCreds {
  credentialId: string;
  credentialSecret: string;
  version: string;
  marketplaceCode: string;
  /** Tag da usare SOLO come partnerTag nelle richieste API (mai per costruire link). */
  apiPartnerTag: string;
  source: AmazonCredSource;
  /** ID del profilo master (parte prima di ':'). */
  masterUserId: string;
}

type Cfg = Record<string, any> | null | undefined;
type Env = Record<string, string | undefined>;

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function masterIdOf(profileId: string): string {
  return String(profileId).split(':')[0];
}

export function isMasterProfile(profileId: string): boolean {
  return !String(profileId).includes(':');
}

/**
 * Nucleo puro: nessun accesso a database o rete.
 * @param profileCfg impostazioni del profilo che fa la richiesta
 * @param masterCfg  impostazioni del master (ignorate se il profilo è già il master)
 */
export function resolveAmazonCredsFrom(
  profileId: string,
  profileCfg: Cfg,
  masterCfg: Cfg,
  env: Env = process.env,
): AmazonCreds | null {
  const master = isMasterProfile(profileId) ? profileCfg : masterCfg;
  const m = (master?.amazon ?? {}) as Record<string, any>;
  const masterUserId = masterIdOf(profileId);

  void env;   // le variabili AMAZON_* generali non vengono più lette (decisione 01/12)
  const mId = s(m.credentialId);
  const mSecret = s(m.credentialSecret);
  const mTag = s(m.affiliateTag);
  if (mId && mSecret && mTag) {
    return {
      credentialId: mId,
      credentialSecret: mSecret,
      version: s(m.version) || '2.2',
      marketplaceCode: (s(m.marketplace) || 'IT').toUpperCase(),
      apiPartnerTag: mTag,
      source: 'master',
      masterUserId,
    };
  }
  return null;   // credenziali personali assenti o incomplete: nessuna richiesta Amazon per questo utente
}

/**
 * Tag per i LINK generati dalle ricerche offerte (amazon-deals, deals-cache).
 * Stessa regola di product.ts: tag del profilo, altrimenti tag del master.
 * Il tag .env (di sistema) si usa solo quando il bot lavora con le credenziali .env,
 * cioè quando il master non ha credenziali proprie: è la configurazione predefinita esplicita.
 */
export function searchLinkTag(profileId: string, profileCfg: Cfg, masterCfg: Cfg, creds: AmazonCreds | null, env: Env = process.env): string {
  const own = s(profileCfg?.amazon?.affiliateTag);
  if (own) return own;
  const master = isMasterProfile(profileId) ? profileCfg : masterCfg;
  const mTag = s(master?.amazon?.affiliateTag);
  void creds; void env;
  return mTag;   // mai il tag generale del bot
}

/** Tag affiliato contenuto in un link Amazon ('' se assente o URL non valido). */
export function linkTagOf(url: string): string {
  try { return new URL(url).searchParams.get('tag') ?? ''; } catch { return ''; }
}

/**
 * true se il link porta il tag .env (di sistema) ma per questo profilo quel tag NON è previsto:
 * né suo, né del suo master, né il bot lavora con le credenziali .env.
 * Serve a non pubblicare per sbaglio, dal pool offerte o dalla ricerca, link con il tag di sistema.
 */
export function hasUnexpectedEnvTag(url: string, profileId: string, profileCfg: Cfg, masterCfg: Cfg, creds: AmazonCreds | null, env: Env = process.env): boolean {
  const envTag = s(env.AMAZON_AFFILIATE_TAG);
  if (!envTag || linkTagOf(url) !== envTag) return false;
  const master = isMasterProfile(profileId) ? profileCfg : masterCfg;
  const allowed = new Set([s(profileCfg?.amazon?.affiliateTag), s(master?.amazon?.affiliateTag)].filter(Boolean));
  void creds;   // il tag generale non è mai previsto per un profilo che non lo ha configurato come proprio
  return !allowed.has(envTag);
}

/** Impostazioni del master per un profilo (null se il profilo è già il master o la riga manca). */
export async function loadMasterCfg(profileId: string): Promise<Record<string, any> | null> {
  if (isMasterProfile(profileId)) return null;
  const [row] = await sql`SELECT data FROM settings WHERE user_id = ${masterIdOf(profileId)}`.catch(() => [] as any[]);
  if (!row?.data) return null;
  return (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) as Record<string, any>;
}

/** Versione con database: legge il master del profilo e risolve. */
export async function resolveAmazonCreds(profileId: string, profileCfg: Cfg): Promise<{ creds: AmazonCreds | null; masterCfg: Record<string, any> | null }> {
  const masterCfg = await loadMasterCfg(profileId);
  return { creds: resolveAmazonCredsFrom(profileId, profileCfg, masterCfg), masterCfg };
}
