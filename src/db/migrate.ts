// `npm run migrate` — applies the schema migrations kept in connection.ts.
// They also run automatically on server startup; this entry point exists so
// the documented command works on its own (it used to point at a missing file).
import { getDb, closeDb } from './connection';
import { config } from '../config';

getDb();
closeDb();
console.log(`Migrations applied to ${config.dbPath}`);
