// Settings → Mobile app. None of these routes is reachable through the relay itself.
import crypto from 'node:crypto';

import express from 'express';

import { printPairingQr, readLocalToken } from './first-run.js';
import { createInvitation, getInstanceId, listDevices, onRelayEvent, refreshUsage, relayStatus, revokeDevice, saveSettings, sendRelayPush } from './relay.service.js';

const localOnly = (req, res, next) => (req.relay ? res.status(403).json({ error: 'not_available_through_relay' }) : next());
const adminOnly = (req, res, next) => (req.user?.account_owner ? next() : res.status(403).json({ error: 'admin_only' }));

export function createRelayRoutes(authenticateToken) {
  const router = express.Router();

  // Public: lets an app tell two servers apart (and replace a v1 account on re-pair).
  router.get('/instance', (_req, res) => res.json({ instanceId: getInstanceId() }));

  // `cloudcli pair`: same machine only, proven by a secret file only the server's user can read.
  router.post('/mobile/local-invitation', localOnly, async (req, res) => {
    const token = readLocalToken(), given = String(req.headers['x-local-token'] || '');
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
    if (!loopback || !token || given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token)) || req.headers['x-forwarded-for']) return res.status(403).json({ error: 'forbidden' });
    const lines = [];
    try {
      const inv = await printPairingQr({ force: true, log: (l) => lines.push(l) });
      if (!inv) return res.status(503).json({ error: 'unavailable', message: lines.join('\n') });
      res.json({ link: inv.link, expiresAt: inv.expiresAt, username: lines.join(' ').match(/connect as "([^"]*)"/)?.[1] || '' });
    } catch (e) { res.status(503).json({ error: e.code || 'relay_unavailable' }); }
  });

  const m = express.Router();
  m.use(localOnly, authenticateToken);
  m.get('/status', async (req, res) => { await refreshUsage(); res.json({ ...relayStatus(), admin: Boolean(req.user.account_owner) }); });
  m.post('/invitations', async (req, res) => {
    try { const inv = await createInvitation(req.user); res.json({ link: inv.link, appLink: inv.appLink, expiresAt: inv.expiresAt }); }
    catch (e) { res.status(e.code === 'rate_limited' ? 429 : 503).json({ error: e.code || 'relay_unavailable' }); }
  });
  m.get('/devices', async (req, res) => res.json({ devices: await listDevices(req.user) }));
  m.delete('/devices/:deviceId', async (req, res) => (await revokeDevice(req.user, req.params.deviceId)) ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' }));
  // "Send a test notification": sealed like any other, to this user's paired phones. Reports what the relay said.
  m.post('/test-notification', async (req, res) => {
    const result = await sendRelayPush(req.user.id, { title: 'MyMu', body: `Test notification from ${relayStatus().computerName}`, kind: 'test', collapseId: null });
    res.json(result);
  });
  m.put('/settings', adminOnly, (req, res) => {
    const { enabled, host, pin, name } = req.body || {};
    if (typeof pin === 'string' && pin && !/^[a-z2-7]{26}$/.test(pin.trim().toLowerCase())) return res.status(400).json({ error: 'bad_fingerprint' });
    saveSettings({ enabled, host, pin, name });
    res.json(relayStatus());
  });
  // Live updates for the page ("Paired: iPhone 13 mini").
  m.get('/events', (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': ok\n\n');
    const off = onRelayEvent((name, data) => {
      if ((name === 'paired' || name === 'removed') && !req.user.account_owner && data.device.userId !== req.user.id) return;
      const body = name === 'paired' || name === 'removed' ? { name: data.device.name, platform: data.device.platform, reason: data.reason } : data;
      res.write(`event: ${name}\ndata: ${JSON.stringify(body)}\n\n`);
    });
    const beat = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => { off(); clearInterval(beat); });
  });
  router.use('/mobile', m);
  return router;
}
