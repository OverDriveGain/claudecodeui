// Idempotency-Key for creating POSTs (24 h per user): a request that finished
// before the client lost its connection is answered from the stored result
// instead of being done twice. Serves direct and relay clients alike.
import { getConnection } from '@/modules/database/index.js';

const DAY = 86400_000, MAX_BODY = 256 * 1024;
const inFlight = new Map();
let ready = false, lastSweep = 0;

function table() {
  const d = getConnection();
  if (!ready) {
    d.exec('CREATE TABLE IF NOT EXISTS idempotency_keys (user_id INTEGER NOT NULL, key TEXT NOT NULL, method TEXT, path TEXT, status INTEGER, content_type TEXT, body BLOB, created_at INTEGER, PRIMARY KEY (user_id, key))');
    ready = true;
  }
  if (Date.now() - lastSweep > 3600_000) { lastSweep = Date.now(); d.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(Date.now() - DAY); }
  return d;
}

/** Call after authentication (needs req.user). */
export function idempotent(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (req.method !== 'POST' || typeof key !== 'string' || !key || key.length > 128 || !req.user?.id) return next();
  const id = `${req.user.id}:${key}`;
  const where = (req.baseUrl || '') + req.path;
  const replay = (row) => {
    res.status(row.status);
    if (row.content_type) res.setHeader('content-type', row.content_type);
    res.setHeader('idempotent-replay', 'true');
    res.end(row.body);
  };
  const stored = table().prepare('SELECT * FROM idempotency_keys WHERE user_id=? AND key=? AND created_at>?').get(req.user.id, key, Date.now() - DAY);
  if (stored) return stored.path === where ? replay(stored) : res.status(422).json({ error: 'idempotency_key_reused' });
  const running = inFlight.get(id);
  if (running) return running.then((row) => (row ? replay(row) : res.status(409).json({ error: 'request_in_progress' })));

  let done;
  inFlight.set(id, new Promise((r) => (done = r)));
  const chunks = []; let size = 0, tooBig = false;
  const keep = (chunk, encoding) => {
    if (!chunk || tooBig) return;
    const b = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : Buffer.from(chunk);
    size += b.length; if (size > MAX_BODY) { tooBig = true; chunks.length = 0; } else chunks.push(b);
  };
  const write = res.write, end = res.end;
  res.write = function (chunk, encoding, cb) { keep(chunk, encoding); return write.call(this, chunk, encoding, cb); };
  res.end = function (chunk, encoding, cb) {
    if (typeof chunk !== 'function') keep(chunk, encoding);
    const r = end.call(this, chunk, encoding, cb);
    setImmediate(() => finish(true)); // the response is complete once end() returns, whatever the socket does next
    return r;
  };
  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    inFlight.delete(id);
    let row = null;
    // Only finished, successful, replayable results are kept; a failure may be retried for real.
    if (ok && !tooBig && res.statusCode >= 200 && res.statusCode < 300) {
      row = { status: res.statusCode, content_type: String(res.getHeader('content-type') || ''), body: Buffer.concat(chunks), path: where };
      try { table().prepare('INSERT OR REPLACE INTO idempotency_keys(user_id,key,method,path,status,content_type,body,created_at) VALUES(?,?,?,?,?,?,?,?)').run(req.user.id, key, req.method, where, row.status, row.content_type, row.body, Date.now()); } catch { row = null; }
    }
    done(row);
  };
  res.once('close', () => finish(res.writableEnded)); // closed without an answer: the client went away, keep nothing
  next();
}
