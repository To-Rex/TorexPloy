/**
 * A worker thread that copies the panel's database to a new file while the panel keeps writing to it. SQLite works
 * on the thread that calls it, and a copy of a large database on the main one would stop every request meanwhile.
 * Metric samples are left out: they are most of the file, and nobody needs last week's processor load on a new server.
 */
import { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';

const { source, target } = workerData as { source: string; target: string };
const live = new DatabaseSync(source, { readOnly: true });
live.prepare('VACUUM INTO ?').run(target);
live.close();
const copy = new DatabaseSync(target);
copy.exec('DELETE FROM metrics_app; DELETE FROM metrics_host; VACUUM;');
copy.close();
