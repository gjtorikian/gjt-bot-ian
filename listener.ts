import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Two Socket Mode consumers can split events between a preview, a quiet
// listener and a full bot. Take the lock before connecting either client.
// SQLite holds only an OS lock on an empty file. A crash releases it too.
export function claimListener(appToken: string, home = homedir()) {
  const dir = join(home, '.gjt-bot-ian', 'listeners');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(appToken).digest('hex');
  const db = new DatabaseSync(join(dir, key + '.lock'));
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new Error('This Slack app already has a local listener. Stop the running bot or reactions process before switching modes.');
    }
    throw error;
  }
  const release = () => {
    process.off('exit', release);
    db.close();
  };
  process.once('exit', release);
  return release;
}
