import type { TenantClient } from '@robbie-brain/db';
import { notFound } from '../../../platform/problem.js';

/**
 * Hold a job's lease for the rest of this transaction, or stop the write (migration 0024).
 *
 * Called first in every transaction that writes a completion's result. A completion is
 * resolved once when it arrives and applied afterwards, so without this a lease that expired
 * meanwhile, or a job reclassified meanwhile, would not stop the writes. The answer when it no
 * longer holds is the same as for an unknown job: telling the two apart tells a caller which
 * job ids exist (§8.4).
 */
export async function holdJobLease(
  client: TenantClient,
  jobId: string,
  servicePrincipalId: string,
): Promise<void> {
  const { rows } = await client.query<{ held: boolean }>('SELECT hold_job_lease($1, $2) AS held', [
    jobId,
    servicePrincipalId,
  ]);
  if (!rows[0]?.held) throw notFound();
}
