import { api } from '../../../api';

/** An entry on the Nexus ledger copy, by its journal, day and Intacct record
 *  number (IA-1296360 is record 1296360, never the number people read on it).
 *  Only an exact match: never the first line of whatever the search returned.
 *  null = the ledger does not have it yet - it syncs from Intacct. */
export async function findLedgerEntry({ recordNo, journal, date }) {
  const d = await api.searchAccountingLedger({ q: String(recordNo), journal, from: date, to: date, limit: 50, offset: 0 });
  const hit = (d?.rows || []).find((l) => String(l.batch_no) === String(recordNo));
  return hit?.entry_id ? { id: hit.entry_id, no: hit.entry_no } : null;
}
