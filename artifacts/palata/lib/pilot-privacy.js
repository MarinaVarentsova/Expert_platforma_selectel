// Only constant table and column names. Always called using a bound user id.
// Preserve order links, counterparties' content and the numeric ratings.
const steps = [
  ['palata_pilot_profiles', 'user_id=$1', "participation='{}'::jsonb, topics='', contributions='{}', formats='{}', remote=false, other_direction='', extra_directions='{}', sro_checked_at=null, sro_checked_by=null"],
  ['palata_pilot_jobs', 'author_id=$1', "summary='[Удалено]', other_direction=''"],
  ['palata_pilot_events', "actor=$1 AND body<>''", "body='[Удалено]'"],
  ['palata_pilot_stars', "reviewer=$1 AND feedback<>''", "feedback=''"],
  ['pse_history', "actor=$1 AND body<>''", "body='[Удалено]'"],
  ['pse_queue', 'alert IN (SELECT id FROM pse_alerts WHERE recipient=$1)'],
  ['pse_alerts', 'recipient=$1'],
  ['pse_devices', 'recipient=$1'],
  ['pse_preferences', 'recipient=$1'],
  ['pse_rsvp', 'recipient=$1'],
  ['pse_inbox', 'recipient=$1', 'hidden=COALESCE(hidden,now()), closed=true']
];
export async function pilotPrivacy(client, id, dryRun = true) {
  const counts = {};
  for (const [table, where, set] of steps) {
    const query = dryRun ? 'SELECT count(*)::int AS n FROM '+table :
      set ? 'UPDATE '+table+' SET '+set : 'DELETE FROM '+table;
    const result = await client.query(query+' WHERE '+where, [id]);
    counts[table] = dryRun ? result.rows[0].n : result.rowCount ?? result.affectedRows;
  }
  return counts;
}
