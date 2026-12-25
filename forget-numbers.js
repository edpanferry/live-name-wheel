// Run once a day by cron: deletes GCash numbers 7 days after their spin, even while the app is asleep.
// Usage: node forget-numbers.js path/to/wheel.db
const fs = require('fs');
const file = process.argv[2];
if (!file || !fs.existsSync(file)) { console.error('Database not found:', file); process.exit(1); }
process.umask(0o077);
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 10000; PRAGMA secure_delete = ON');
const { changes } = db.prepare('UPDATE spins SET gcash = NULL WHERE gcash IS NOT NULL AND at <= ?').run(Date.now() - 7 * 864e5); // same 7 days as NUMBER_MS in server.js
db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); // so deleted numbers don't linger in the side file
db.close();
fs.writeFileSync(file.replace(/[^\\/]*$/, 'last-cleanup.txt'), `${new Date().toISOString()} deleted ${changes}\n`);
