// First run on a terminal: the one question, and a pairing QR printed in the
// terminal for machines without a screen. `cloudcli pair` prints a fresh one.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { createRequire } from 'node:module';

import { appConfigDb, getDatabasePath, userDb } from '@/modules/database/index.js';

import { createInvitation, relayStatus, DEFAULT_RELAY_PIN } from './relay.service.js';

const require = createRequire(import.meta.url);
const localTokenFile = () => path.join(path.dirname(getDatabasePath()), 'mymu-local.token');

/** "Use MyMu on your phone? (Y/n)": asked once, only on an interactive terminal. */
export async function askPhoneAccessOnce() {
  if (appConfigDb.get('relay_enabled') != null || process.env.MYMU_RELAY != null) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return; // services and containers: switch it on in Settings → Mobile app
  if (!(appConfigDb.get('relay_pin') || DEFAULT_RELAY_PIN)) return; // no relay known to this build yet: nothing to offer, ask once one is set
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(''), 60_000);
    rl.question('\nUse MyMu on your phone? (Y/n) ', (a) => { clearTimeout(timer); resolve(a); });
  });
  rl.close();
  const yes = !/^\s*n/i.test(String(answer));
  appConfigDb.set('relay_enabled', yes ? '1' : '0');
  console.log(yes ? 'Phone access is on. You can change this in Settings → Mobile app.\n' : 'Phone access stays off. You can turn it on in Settings → Mobile app.\n');
}

export function qrText(link) {
  return new Promise((resolve) => require('qrcode-terminal').generate(link, { small: true }, resolve));
}

/** Prints a pairing QR for the admin when nothing is paired yet. */
export async function printPairingQr({ force = false, log = console.log } = {}) {
  const s = relayStatus();
  if (!s.enabled) return log('Phone access is off. Turn it on in Settings → Mobile app.');
  if (!s.connected) return log(`Phone access is on, but the relay (${s.host}) is not reachable yet${s.error ? `: ${s.error}` : ''}.`);
  const admin = userDb.getFirstUser();
  if (!admin) return log('Create your account in the web UI first; then Settings → Mobile app shows the pairing code.');
  if (!force && appConfigDb.get('relay_qr_printed') === '1') return undefined;
  const inv = await createInvitation(admin);
  appConfigDb.set('relay_qr_printed', '1');
  log(`\nScan with the MyMu app (Add computer → Scan QR) to connect as "${admin.username}":\n`);
  log(await qrText(inv.link));
  log(`Or open this link on the phone:\n${inv.link}\n\nWorks once, for 5 minutes. A new code: Settings → Mobile app, or "cloudcli pair".\n`);
  return inv;
}

/** Local-only secret so `cloudcli pair` can ask the running server for a code. */
export function ensureLocalToken() {
  const file = localTokenFile();
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return token;
}
export function readLocalToken() { try { return fs.readFileSync(localTokenFile(), 'utf8').trim(); } catch { return null; } }

export async function pairFromCli(port, log = console.log) {
  const token = readLocalToken();
  if (!token) { log('The server is not running (start it with "cloudcli start").'); return 1; }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/mobile/local-invitation`, { method: 'POST', headers: { 'x-local-token': token } });
    const body = await res.json();
    if (!res.ok) { log(body.message || `Could not make a pairing code (${body.error}).`); return 1; }
    log(`\nScan with the MyMu app (Add computer → Scan QR) to connect as "${body.username}":\n`);
    log(await qrText(body.link));
    log(`Or open this link on the phone:\n${body.link}\n\nWorks once, for 5 minutes.\n`);
    return 0;
  } catch { log(`No server answered on port ${port}. Start it with "cloudcli start".`); return 1; }
}
