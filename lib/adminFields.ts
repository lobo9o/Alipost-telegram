// Campi amministrativi delle impostazioni: li imposta solo il pannello admin
// (api/admin/dashboard.ts, protetto da ADMIN_PASSWORD). Un utente non può crearli,
// modificarli o cancellarli salvando le proprie impostazioni (api/settings).
//
// `blocked` sta sul profilo master (user_id senza ':') ed è letto dal ciclo di
// pubblicazione (autopost/publish.ts, blockedRoots). Questo modulo NON cambia cosa
// viene fermato dal blocco: garantisce solo che il valore non si perda.

import sql from './db.js';

export const ADMIN_ONLY_FIELDS = ['blocked'] as const;

/** Copia dei dati inviati dall'utente senza i campi amministrativi. */
export function stripAdminOnlyFields<T extends Record<string, any>>(data: T): T {
  const copy: Record<string, any> = { ...data };
  for (const k of ADMIN_ONLY_FIELDS) delete copy[k];
  return copy as T;
}

/**
 * Frammento SQL: i campi amministrativi già salvati nella riga corrente di `settings`
 * (oggetto vuoto se non ci sono). Da usare dentro UPDATE / ON CONFLICT DO UPDATE, dove
 * `settings.data` è il valore attuale della riga: la lettura e la scrittura avvengono
 * nella stessa istruzione, quindi un salvataggio contemporaneo non può perdere il blocco.
 * Gestisce anche righe legacy salvate come stringa JSON.
 */
export function keepAdminFieldsSql() {
  return sql`(
    CASE
      WHEN jsonb_typeof(settings.data) = 'object' AND settings.data ? 'blocked'
        THEN jsonb_build_object('blocked', settings.data -> 'blocked')
      WHEN jsonb_typeof(settings.data) = 'string'
           AND left(settings.data #>> '{}', 1) = '{'
           AND (settings.data #>> '{}')::jsonb ? 'blocked'
        THEN jsonb_build_object('blocked', (settings.data #>> '{}')::jsonb -> 'blocked')
      ELSE '{}'::jsonb
    END
  )`;
}
