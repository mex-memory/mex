import { runRecordBackup, validBackupDate } from "./backups.js";
import { isAbsolute } from "node:path";

const [home, date] = process.argv.slice(2);
if (!home || !isAbsolute(home) || !date || !validBackupDate(date)) {
  process.exitCode = 1;
} else {
  const outcome = await runRecordBackup({ home, now: new Date(date) });
  if (outcome !== "already-attempted") process.stdout.write(`${new Date().toISOString()} record backup ${date}: ${outcome}\n`);
}
