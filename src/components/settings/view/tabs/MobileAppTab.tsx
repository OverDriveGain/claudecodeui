// MYMU: Settings → Mobile app. Pair the MyMu app by QR, manage paired devices,
// and (admin) switch phone access and choose the relay.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, RefreshCw, Smartphone, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import QRCode from 'qrcode';

import { authenticatedFetch } from '../../../../utils/api';
import { Button } from '../../../../shared/view/ui';
import SettingsSection from '../SettingsSection';

type Status = {
  enabled: boolean; host: string; pin: string; configured: boolean; connected: boolean; isDefaultRelay: boolean;
  computerName: string; plan: string | null; error: string | null; admin: boolean;
  usage: { bytes: number; limit: number; throttled: boolean } | null;
};
type Device = {
  deviceId: string; name: string; platform: string; username: string; own: boolean;
  pairedAt: number; lastSeen: number; online: boolean; notifications: boolean | null;
};
type Invitation = { link: string; appLink: string; expiresAt: number };

const ERRORS: Record<string, string> = {
  not_configured: 'Enter the relay address and its fingerprint to turn phone access on.',
  relay_unavailable: 'The relay cannot be reached right now. It reconnects by itself.',
  relay_pin_mismatch: 'The relay did not prove the fingerprint you entered. Check the address and fingerprint.',
  relay_key_expired: 'The relay presented an expired key. Ask whoever runs the relay.',
  too_many_computers: 'Too many new computers registered from this network today. Try again tomorrow.',
  rate_limited: 'Too many pairing codes in the last hour. Try again later.',
  traffic_throttled: 'This computer passed the relay’s fair-use traffic limit and is slowed down until usage drops.',
  version_unsupported: 'The relay speaks a newer protocol. Update this server.',
  disabled: 'Phone access is off.',
};
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(n < 1024 ** 3 ? 2 : 1)} GB`;
const ago = (t: number) => {
  if (!t) return 'never';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};

export default function MobileAppTab() {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<Status | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [qr, setQr] = useState('');
  const [left, setLeft] = useState(0);
  const [copied, setCopied] = useState(false);
  const [justPaired, setJustPaired] = useState('');
  const [error, setError] = useState('');
  const [host, setHost] = useState('');
  const [pin, setPin] = useState('');
  const known = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    const [s, d] = await Promise.all([authenticatedFetch('/api/mobile/status'), authenticatedFetch('/api/mobile/devices')]);
    if (s.ok) {
      const body = (await s.json()) as Status;
      setStatus(body);
      setHost((h) => h || (body.isDefaultRelay ? '' : body.host));
      setPin((p) => p || (body.isDefaultRelay ? '' : body.pin));
    }
    if (d.ok) {
      const list = ((await d.json()) as { devices: Device[] }).devices;
      // A device that appears while a code is on screen is the one that just scanned it.
      if (known.current) {
        const fresh = list.find((x) => !known.current!.has(x.deviceId));
        if (fresh) { setJustPaired(fresh.name); setInvitation(null); setQr(''); }
      }
      known.current = new Set(list.map((x) => x.deviceId));
      setDevices(list);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = setInterval(() => { void load(); }, invitation ? 2000 : 10000);
    return () => clearInterval(timer);
  }, [load, invitation]);
  useEffect(() => {
    if (!invitation) return undefined;
    const tick = () => {
      const s = Math.max(0, Math.round((invitation.expiresAt - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) { setInvitation(null); setQr(''); }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [invitation]);

  const newCode = async () => {
    setError(''); setJustPaired(''); setCopied(false);
    const res = await authenticatedFetch('/api/mobile/invitations', { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { setError(ERRORS[body.error] || 'Could not make a pairing code.'); return; }
    setInvitation(body as Invitation);
    setQr(await QRCode.toDataURL((body as Invitation).link, { errorCorrectionLevel: 'M', margin: 2, width: 560 }));
  };
  const copyLink = async () => {
    if (!invitation) return;
    await navigator.clipboard.writeText(invitation.link);
    setCopied(true);
  };
  const revoke = async (d: Device) => {
    if (!confirm(t('mobile.revokeConfirm', 'Remove {{name}}? It will have to scan a new code to connect again.', { name: d.name }))) return;
    await authenticatedFetch(`/api/mobile/devices/${d.deviceId}`, { method: 'DELETE' });
    await load();
  };
  const saveSettings = async (patch: Record<string, unknown>) => {
    setError('');
    const res = await authenticatedFetch('/api/mobile/settings', { method: 'PUT', body: JSON.stringify(patch) });
    if (!res.ok) { const body = await res.json().catch(() => ({})); setError(body.error === 'bad_fingerprint' ? 'That fingerprint is not valid: it is 26 letters and digits, printed by the relay when it starts.' : 'Could not save.'); return; }
    setInvitation(null); setQr('');
    await load();
  };

  if (!status) return null;
  const inputClass = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground shadow-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30';
  const problem = error || (status.enabled && status.error ? ERRORS[status.error] || status.error : '');
  const canPair = status.enabled && status.connected;

  return (
    <div className="space-y-6">
      <SettingsSection title={t('mobile.title', 'MyMu on your phone')} description={t('mobile.description', 'Scan a code with the MyMu app to use this computer’s agents from anywhere. Nothing to set up on your network. Everything between your phone and this computer is end-to-end encrypted; the relay in between cannot read it.')}>
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center gap-2 text-sm">
            <span className={`h-2 w-2 rounded-full ${canPair ? 'bg-green-500' : status.enabled ? 'bg-amber-500' : 'bg-muted-foreground/40'}`} />
            <span className="text-foreground">
              {!status.enabled ? t('mobile.off', 'Phone access is off') : status.connected ? t('mobile.connected', 'Connected to the relay as “{{name}}”', { name: status.computerName }) : t('mobile.connecting', 'Not connected to the relay')}
            </span>
          </div>
          {problem && <p className="mt-2 text-sm text-destructive">{problem}</p>}

          {canPair && !invitation && (
            <div className="mt-4">
              {justPaired && <p className="mb-3 flex items-center gap-2 text-sm font-medium text-green-600"><Check className="h-4 w-4" />{t('mobile.paired', 'Paired: {{name}}', { name: justPaired })}</p>}
              <Button onClick={newCode}><Smartphone className="mr-2 h-4 w-4" />{t('mobile.showCode', 'Show pairing code')}</Button>
            </div>
          )}

          {invitation && qr && (
            <div className="mt-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-6">
              <img src={qr} alt={t('mobile.qrAlt', 'Pairing QR code')} className="h-56 w-56 rounded-lg bg-white p-1" />
              <div className="space-y-3 text-sm">
                <p className="text-foreground">{t('mobile.scanHint', 'In MyMu: Add computer → Scan QR. The phone’s camera works too.')}</p>
                <p className="text-muted-foreground">{t('mobile.expires', 'Works once. Expires in {{m}}:{{s}}', { m: Math.floor(left / 60), s: String(left % 60).padStart(2, '0') })}</p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={newCode}><RefreshCw className="mr-2 h-4 w-4" />{t('mobile.newCode', 'New code')}</Button>
                  <Button variant="outline" onClick={copyLink}>{copied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied ? t('mobile.copied', 'Copied') : t('mobile.copyLink', 'Copy pairing link')}</Button>
                </div>
                <p className="text-xs text-muted-foreground">{t('mobile.linkHint', 'Can’t point the camera at this screen? Send the link to your phone and tap it, or scan a screenshot of the code from inside the app.')}</p>
              </div>
            </div>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title={t('mobile.devices', 'Paired devices')} description={status.admin ? t('mobile.devicesAdmin', 'All phones paired with this computer.') : t('mobile.devicesOwn', 'Phones paired with your account.')}>
        {devices.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('mobile.noDevices', 'No phone is paired yet.')}</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {devices.map((d) => (
              <li key={d.deviceId} className="flex items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{d.name} <span className="font-normal text-muted-foreground">· {d.platform === 'ios' ? 'iPhone' : d.platform === 'android' ? 'Android' : d.platform}{status.admin && !d.own ? ` · ${d.username}` : ''}</span></p>
                  <p className="text-xs text-muted-foreground">
                    {t('mobile.pairedOn', 'Paired {{date}}', { date: new Date(d.pairedAt).toLocaleDateString() })} · {d.online ? t('mobile.online', 'connected now') : t('mobile.lastSeen', 'last seen {{when}}', { when: ago(d.lastSeen) })}
                    {d.notifications === false ? ` · ${t('mobile.pushOff', 'Notifications off on this phone')}` : d.notifications ? ` · ${t('mobile.pushOn', 'notifications on')}` : ''}
                  </p>
                </div>
                <Button variant="outline" onClick={() => revoke(d)}><Trash2 className="mr-2 h-4 w-4" />{t('mobile.revoke', 'Revoke')}</Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>

      {status.admin && (
        <SettingsSection title={t('mobile.access', 'Phone access')} description={t('mobile.accessDescription', 'Off disconnects this computer from the relay. Paired phones are kept and work again when you switch it back on.')}>
          <div className="space-y-4 rounded-lg border border-border bg-card p-4">
            <label className="flex items-center gap-3 text-sm text-foreground">
              <input type="checkbox" checked={status.enabled} onChange={(e) => saveSettings({ enabled: e.target.checked })} />
              {t('mobile.allow', 'Allow phone access')}
            </label>
            {status.usage && (
              <p className="text-sm text-muted-foreground">
                {t('mobile.usage', 'Relay traffic, last 30 days: {{used}} of {{limit}}', { used: gb(status.usage.bytes), limit: gb(status.usage.limit) })}
                {status.usage.throttled ? ` · ${t('mobile.throttled', 'slowed down until usage drops')}` : ''}
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('mobile.relayHost', 'Relay address')}</label>
                <input className={inputClass} value={host} onChange={(e) => setHost(e.target.value)} placeholder={status.isDefaultRelay ? status.host : 'relay.example.com'} />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('mobile.relayPin', 'Relay fingerprint')}</label>
                <input className={inputClass} value={pin} onChange={(e) => setPin(e.target.value)} placeholder={status.isDefaultRelay && status.pin ? status.pin : t('mobile.relayPinHint', '26 characters, printed by the relay')} />
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Button variant="outline" disabled={!host.trim() || !pin.trim()} onClick={() => saveSettings({ host, pin })}>{t('mobile.saveRelay', 'Use this relay')}</Button>
              <p className="text-xs text-muted-foreground">{t('mobile.relayNote', 'Leave empty to use the MyMu relay. Changing the relay means pairing your phones again.')}</p>
            </div>
          </div>
        </SettingsSection>
      )}
    </div>
  );
}
