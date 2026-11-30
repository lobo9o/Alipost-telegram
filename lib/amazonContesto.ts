// Priorità della richiesta Amazon in corso, propagata senza modificare ogni firma (AsyncLocalStorage).
// I punti d'ingresso (Monitor, ricerca manuale, controlli prezzi, cache) la impostano; creatorsFetch la legge.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrioritaRichiesta } from './amazonGestore.js';

const als = new AsyncLocalStorage<{ priorita: PrioritaRichiesta }>();
export function conPriorita<T>(priorita: PrioritaRichiesta, fn: () => Promise<T>): Promise<T> { return als.run({ priorita }, fn); }
export function prioritaCorrente(): PrioritaRichiesta | undefined { return als.getStore()?.priorita; }

/** Priorità di un controllo prezzi: errori di prezzo nelle prime 24 h > offerte normali nelle prime 24 h > il resto. */
export function prioritaControllo(post: { customText?: unknown; publishedAt?: unknown }, ora = Date.now()): PrioritaRichiesta {
  const eta = post.publishedAt ? ora - new Date(String(post.publishedAt)).getTime() : Infinity;
  const errore = String(post.customText ?? '').toUpperCase().includes('ERRORE');
  if (eta <= 24 * 3600_000) return errore ? 'errore' : 'recente';
  return 'vecchio';
}
