import Database from 'better-sqlite3';
import { decrypt } from '../src/services/encryption';

// Find clawx's API key hash, then send a /v1/messages request
// matching what Claude Code (claude-cli/2.1.104) would send
const USER_ID = '2d47ae11-ccab-4423-a85b-879b06475389';

const db = new Database('./data/openclaw.db', { readonly: true });
const key = db.prepare('SELECT key_prefix FROM api_keys WHERE user_id = ?').get(USER_ID) as any;
db.close();

// The key is stored hashed, so we can't recover the plaintext from the DB.
// Find the plaintext via env or known config — fall back to constructing a test request via the running server.

// Use server route — pick a different test approach: hit the local router's /v1/messages
// using a test key. Look up the gateway admin for the test or check env.
console.log('Use admin API to mint a test key, OR look at running process env');
