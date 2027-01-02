// MYMU: cross-host file federation + remote/local project file routes +
// delivered-file endpoints, extracted verbatim from the pre-port server root
// (FORK.md S5). Registered BEFORE the module project routes so these fork
// implementations (remote:cse_ awareness + sudo-aware cross-user reads) win.
import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import os from 'os';
import mime from 'mime-types';

import { projectsDb } from '../modules/database/index.js';
import { federationToken, inboundFederationEnabled, outboundFederationEnabled, federationPeers, peerFetch, resolveSessionPeer } from '../services/federation.js';
import { agentHandoverService } from '../modules/providers/index.js';
import { resolveLocalSession } from '../services/local-sessions.js';
import { getRemoteAgentCwd, isRemoteProjectId, sessionIdFromProjectId, isAgentCaptureAllowed } from '../services/rc.service.js';
import { ownerForPath, readFileAsUser, readFileRangeAsUser, fileSizeAsUser, existsAsUser, isDirAsUser, treeAsUser, overwriteFileAsUser, writeFileAsUser, mkdirAsUser, renameAsUser, removeAsUser } from '../services/user-fs.js';
// MYMU: per-user visibility. These were USED below but never imported — a
// ReferenceError on every local-project file call (this is a .js file, so tsc
// never saw it; same class as the two latent import bugs fixed 2026-08-29).
import { currentAgentAllow, currentLinuxUser, isNameAllowedForUser, isNameDeniedForUser, isPathOwnedByLinuxUser } from '../services/user-context.js';
import multer from 'multer';

// Helper: permissions to rwx format
function permToRwx(perm) {
    const r = perm & 4 ? 'r' : '-';
    const w = perm & 2 ? 'w' : '-';
    const x = perm & 1 ? 'x' : '-';
    return r + w + x;
}

// Bounded filesystem concurrency for tree walks (mirrors the old server root).
const DEFAULT_FS_CONCURRENCY = 64;
const parsedFsConcurrency = Number.parseInt(process.env.FS_CONCURRENCY || '', 10);
const FS_CONCURRENCY = Number.isFinite(parsedFsConcurrency) && parsedFsConcurrency > 0
    ? parsedFsConcurrency
    : DEFAULT_FS_CONCURRENCY;
let activeFsOperations = 0;
const pendingFsOperations = [];

async function acquire() {
    if (activeFsOperations < FS_CONCURRENCY) {
        activeFsOperations += 1;
        return;
    }
    await new Promise((resolve) => {
        pendingFsOperations.push(resolve);
    });
}

function release() {
    const next = pendingFsOperations.shift();
    if (next) {
        next();
        return;
    }
    activeFsOperations = Math.max(0, activeFsOperations - 1);
}

const IGNORED_DIRS = new Set([
    'node_modules', 'dist', 'build', '.next', '.nuxt', '.cache', '.parcel-cache',
    '.git', '.svn', '.hg',
    '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'venv', '.venv',
    'target', 'vendor',
    '.gradle', '.idea', 'coverage', '.nyc_output'
]);

async function resolveProjectRootById(projectId) {
    if (isRemoteProjectId(projectId)) {
        return await getRemoteAgentCwd(sessionIdFromProjectId(projectId));
    }
    const projectPath = await projectsDb.getProjectPathById(projectId);
    // Agent-restricted users (agent_allow set) may browse only the local project
    // that matches their agent name OR that lives in their mapped linux user's
    // home (path-ownership rule) — the same scope the projects list shows.
    // agent_deny overrides both clauses (allow-list AND path-ownership).
    if (
        projectPath &&
        (isNameDeniedForUser(path.basename(projectPath)) ||
            (currentAgentAllow()?.length &&
                !isNameAllowedForUser(path.basename(projectPath)) &&
                !isPathOwnedByLinuxUser(projectPath, currentLinuxUser())))
    ) {
        return null;
    }
    return projectPath;
}

function validatePathInProject(projectRoot, targetPath) {
    const resolved = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(projectRoot, targetPath);
    const normalizedRoot = path.resolve(projectRoot) + path.sep;
    if (!resolved.startsWith(normalizedRoot)) {
        return { valid: false, error: 'Path must be under project root' };
    }
    return { valid: true, resolved };
}

// oxlint-disable-next-line oxc/only-used-in-recursion -- kept for callers that pass it
async function getFileTree(dirPath, maxDepth = 3, currentDepth = 0, showHidden = true, dirDev = null) {
    // Device id of the directory being listed — used to detect mount boundaries.
    // Network mounts (rclone/NFS/SMB) inside a project make the eager walk crawl
    // or hang (each readdir is a network round-trip, EIO storms on server errors),
    // so the walk never descends across a filesystem boundary: the mount shows as
    // a truncated directory and its contents load on demand when opened.
    if (dirDev === null) {
        try { dirDev = (await fsPromises.lstat(dirPath)).dev; } catch { dirDev = null; }
    }
    // Using fsPromises from import
    let entries;
    try {
        await acquire();
        try {
            entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
        } finally {
            release();
        }
    } catch (error) {
        // Only log non-permission errors to avoid spam
        if (error.code !== 'EACCES' && error.code !== 'EPERM') {
            console.error('Error reading directory:', error);
        }
        return [];
    }

    const filteredEntries = entries.filter((entry) => !(entry.isDirectory() && IGNORED_DIRS.has(entry.name)));

    // Process every entry in parallel. On high-latency filesystems (NFS/SMB)
    // serial stat() was the real bottleneck — issuing them concurrently lets
    // the kernel pipeline the round-trips and the recursive calls overlap too.
    const items = await Promise.all(filteredEntries.map(async (entry) => {
        const itemPath = path.join(dirPath, entry.name);
        const item = {
            name: entry.name,
            path: itemPath,
            type: entry.isDirectory() ? 'directory' : 'file'
        };
        let entryDev = null;

        // Get file stats for additional metadata
        try {
            await acquire();
            try {
              const stats = await fsPromises.lstat(itemPath);
              entryDev = stats.dev;
              item.size = stats.size;
              item.modified = stats.mtime.toISOString();

              // Mark symlinks so UI can distinguish them
              if (stats.isSymbolicLink()) {
                item.isSymlink = true;
              }

              // Convert permissions to rwx format
              const mode = stats.mode;
              const ownerPerm = (mode >> 6) & 7;
              const groupPerm = (mode >> 3) & 7;
              const otherPerm = mode & 7;
              item.permissions =
                ((mode >> 6) & 7).toString() +
                ((mode >> 3) & 7).toString() +
                (mode & 7).toString();
              item.permissionsRwx =
                permToRwx(ownerPerm) +
                permToRwx(groupPerm) +
                permToRwx(otherPerm);
            } finally {
                release();
            }
        } catch (statError) {
            // If stat fails, provide default values
            item.size = 0;
            item.modified = null;
            item.permissions = '000';
            item.permissionsRwx = '---------';
        }

        if (entry.isDirectory()) {
            const crossesMount = dirDev !== null && entryDev !== null && entryDev !== dirDev;
            if (crossesMount) {
                // Different filesystem (rclone/NFS/SMB/bind mount) — never walk it
                // eagerly; the client fetches its contents on demand via ?path=.
                item.truncated = true;
                item.mount = true;
            } else if (currentDepth < maxDepth) {
                // Recurse. Let readdir's own EACCES bubble up through the catch in
                // the recursive call rather than doing a separate access() probe
                // (which doubled the round-trip count on SMB without adding info).
                // The recursive call starts with a bounded readdir; holding a permit
                // for the whole subtree can deadlock when sibling directories are
                // waiting on their own children.
                item.children = await getFileTree(itemPath, maxDepth, currentDepth + 1, showHidden, entryDev);
            } else {
                // Depth cutoff — the directory exists but its contents weren't
                // walked; the client loads them on demand (lazy expansion).
                item.truncated = true;
            }
        }

        return item;
    }));

    return items.sort((a, b) => {
        if (a.type !== b.type) {
            return a.type === 'directory' ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
    });
}

/**
 * One `Range: bytes=a-b` header against a file of `size` bytes → the inclusive
 * span to serve, or null when it is malformed or unsatisfiable (answer 416).
 * Suffix ranges ("bytes=-500" = last 500 bytes) and open ends are supported.
 */
export function parseByteRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (!match || (match[1] === '' && match[2] === '')) return null;
    let start = match[1] === '' ? null : parseInt(match[1], 10);
    let end = match[2] === '' ? null : parseInt(match[2], 10);
    if (start === null) {
        start = Math.max(0, size - (end ?? 0));
        end = size - 1;
    } else if (end === null || end >= size) {
        end = size - 1;
    }
    if (start > end || start >= size) return null;
    return { start, end };
}

export default function registerRemoteFileRoutes(app, authenticateToken) {

// ============================================================================
// CROSS-HOST FILE FEDERATION
// ----------------------------------------------------------------------------
// An agent shown in the Agents view may run on a DIFFERENT host than this CCUI
// instance. Its files live on that host's disk, so we can't read them locally.
// Each CCUI instance therefore exposes token-authed, cwd-jailed, READ-ONLY
// endpoints that serve files for the agents running on ITS OWN host (resolved
// via ~/.claude/sessions). When a user browses a remote agent this instance
// can't resolve locally, the file routes forward the request to the peer that
// owns the session (see the proxy fallbacks below).
//
// Auth is host-to-host (shared CCUI_FEDERATION_TOKEN), NOT per-user: the CALLING
// instance enforces per-user visibility (isAgentCaptureAllowed) BEFORE it
// proxies, so a restricted user can never reach an out-of-scope agent's files.
// ============================================================================

/** Gate the federation endpoints on the shared host-to-host token. */
function requireFederationToken(req, res, next) {
    const expected = federationToken();
    if (!expected || !inboundFederationEnabled()) {
        return res.status(404).json({ error: 'Federation not enabled' });
    }
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (token !== expected) {
        return res.status(401).json({ error: 'Invalid federation token' });
    }
    next();
}

/**
 * Stream a resolved file to the response with correct mime type and HTTP Range
 * support (video/audio seeking). Shared by the user-facing byte route and the
 * federation peer endpoint. `resolved` must already be jail-checked.
 */
async function serveFileBytes(req, res, resolved, readAs) {
    const mimeType = mime.lookup(resolved) || 'application/octet-stream';
    // One-instance-per-host: a path in a mapped FOREIGN linux user's home is
    // read AS that user (sudo/su). `readAs` (agent hand-overs) also covers the
    // agent's 0700 Claude temp tree. Same Range contract as the streaming path
    // below: iPhone audio/video refuses a source that cannot serve 206.
    const crossUser = readAs !== undefined ? readAs : ownerForPath(resolved);
    if (crossUser) {
        const gone = () => res.status(404).json({ error: 'File not found', reason: 'gone' });
        try {
            if (!req.headers.range) {
                const bytes = await readFileAsUser(crossUser, resolved);
                res.setHeader('Content-Type', mimeType);
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('Content-Length', bytes.length);
                return res.end(bytes);
            }
            const size = await fileSizeAsUser(crossUser, resolved);
            if (size === null) return gone();
            const span = parseByteRange(req.headers.range, size);
            res.setHeader('Accept-Ranges', 'bytes');
            if (!span) {
                res.setHeader('Content-Range', `bytes */${size}`);
                return res.status(416).end();
            }
            const bytes = await readFileRangeAsUser(crossUser, resolved, span.start, span.end - span.start + 1);
            // The file may have shrunk between stat and read: answer what was read.
            const end = span.start + bytes.length - 1;
            if (bytes.length === 0) {
                res.setHeader('Content-Range', `bytes */${size}`);
                return res.status(416).end();
            }
            res.status(206);
            res.setHeader('Content-Type', mimeType);
            res.setHeader('Content-Range', `bytes ${span.start}-${end}/${size}`);
            res.setHeader('Content-Length', bytes.length);
            return res.end(bytes);
        } catch {
            return gone();
        }
    }
    try {
        await fsPromises.access(resolved);
    } catch {
        return res.status(404).json({ error: 'File not found', reason: 'gone' });
    }

    res.setHeader('Content-Type', mimeType);

    const stat = await fsPromises.stat(resolved);
    const fileSize = stat.size;
    res.setHeader('Accept-Ranges', 'bytes');

    if (req.headers.range) {
        const span = parseByteRange(req.headers.range, fileSize);
        if (!span) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            return res.status(416).end();
        }
        const { start, end } = span;

        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', end - start + 1);
        const rangeStream = fs.createReadStream(resolved, { start, end });
        rangeStream.pipe(res);
        rangeStream.on('error', (error) => {
            console.error('Error streaming file range:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error reading file' });
            }
        });
        return;
    }

    // No range: stream the whole file.
    res.setHeader('Content-Length', fileSize);
    const fileStream = fs.createReadStream(resolved);
    fileStream.pipe(res);
    fileStream.on('error', (error) => {
        console.error('Error streaming file:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Error reading file' });
        }
    });
}

/**
 * Answer a delivered-file request from an agent hand-over verdict: serve the
 * bytes inline (mime-typed, Range-capable, so images render and audio/video
 * seek) or a JSON refusal `{ error, reason }` (403 = not handed over / not
 * shareable, 404 = gone from disk).
 */
async function serveHandoverVerdict(req, res, verdict) {
    if (!verdict.ok) {
        return res.status(verdict.status).json({ error: verdict.error, reason: verdict.reason });
    }
    // ASCII fallback + RFC 5987 UTF-8 name: a raw non-latin1 name in a header throws.
    const name = path.basename(verdict.resolved);
    const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    res.setHeader('Content-Disposition', `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    await serveFileBytes(req, res, verdict.resolved, verdict.readAs ?? null);
}

// ── Peer-serving endpoints (this host answers for its OWN local sessions) ────

// Ownership probe: does THIS host run the session? Returns its cwd/name/status.
app.get('/api/federation/resolve', requireFederationToken, (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session : '';
    const local = resolveLocalSession(session);
    if (!local) {
        return res.status(404).json({ error: 'Session not on this host' });
    }
    res.json({ cwd: local.cwd, name: local.name ?? null, status: local.status ?? null });
});

// File tree for a locally-owned session (cwd-jailed by getFileTree's root).
app.get('/api/federation/files', requireFederationToken, async (req, res) => {
    try {
        const session = typeof req.query.session === 'string' ? req.query.session : '';
        const local = resolveLocalSession(session);
        if (!local) {
            return res.status(404).json({ error: 'Session not on this host' });
        }
        // Same lazy-loading contract as the main files route (depth bound + jailed
        // subtree re-root) — the calling host forwards the browser's params.
        const depthRaw = Number.parseInt(String(req.query.depth ?? ''), 10);
        const treeDepth = Number.isFinite(depthRaw) ? Math.min(Math.max(depthRaw, 1), 10) : 10;
        const subPath = typeof req.query.path === 'string' ? req.query.path : '';
        let treeRoot = local.cwd;
        if (subPath) {
            const validation = validatePathInProject(local.cwd, subPath);
            if (!validation.valid) {
                return res.status(403).json({ error: validation.error });
            }
            treeRoot = validation.resolved;
        }
        try {
            await fsPromises.access(treeRoot);
        } catch {
            return res.status(404).json({ error: `Project path not found: ${treeRoot}` });
        }
        const files = await getFileTree(treeRoot, treeDepth, 0, true);
        // Multi-MB tree JSON is gzipped by the app-wide compression middleware
        // (the caller sends Accept-Encoding: gzip) — essential over slow mesh links.
        res.json(files);
    } catch (error) {
        console.error('[ERROR] Federation file tree error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Text file read for a locally-owned session, cwd-jailed.
app.get('/api/federation/file', requireFederationToken, async (req, res) => {
    try {
        const session = typeof req.query.session === 'string' ? req.query.session : '';
        const filePath = typeof req.query.filePath === 'string' ? req.query.filePath : '';
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }
        const local = resolveLocalSession(session);
        if (!local) {
            return res.status(404).json({ error: 'Session not on this host' });
        }
        const validation = validatePathInProject(local.cwd, filePath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const content = await fsPromises.readFile(validation.resolved, 'utf8');
        res.json({ content, path: validation.resolved });
    } catch (error) {
        if (error.code === 'ENOENT') {
            return res.status(404).json({ error: 'File not found' });
        }
        if (error.code === 'EACCES') {
            return res.status(403).json({ error: 'Permission denied' });
        }
        res.status(500).json({ error: error.message });
    }
});

// Raw bytes (with Range) for a locally-owned session, cwd-jailed.
app.get('/api/federation/files/content', requireFederationToken, async (req, res) => {
    try {
        const session = typeof req.query.session === 'string' ? req.query.session : '';
        const filePath = typeof req.query.path === 'string' ? req.query.path : '';
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }
        const local = resolveLocalSession(session);
        if (!local) {
            return res.status(404).json({ error: 'Session not on this host' });
        }
        const validation = validatePathInProject(local.cwd, filePath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        await serveFileBytes(req, res, validation.resolved);
    } catch (error) {
        console.error('Error serving federated binary file:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: error.message });
        }
    }
});

// Delivered file (SendUserFile) for a locally-owned session. Unlike the cwd-jailed
// endpoints, a delivered path may sit anywhere on disk — so the gate is the agent's
// OWN act of delivering it: this host re-derives the allowlist from the session's
// relay events and serves only paths that appear in a SendUserFile tool_use.
app.get('/api/federation/delivered-file', requireFederationToken, async (req, res) => {
    try {
        const session = typeof req.query.session === 'string' ? req.query.session : '';
        const filePath = typeof req.query.path === 'string' ? req.query.path : '';
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path', reason: 'missing_path' });
        }
        if (!resolveLocalSession(session)) {
            return res.status(404).json({ error: 'Session not on this host', reason: 'agent_not_found' });
        }
        await serveHandoverVerdict(req, res, await agentHandoverService.resolveHandover(session, filePath));
    } catch (error) {
        console.error('Error serving federated delivered file:', error);
        if (!res.headersSent) res.status(500).json({ error: error.message });
    }
});

// ── Proxy fallbacks (this host FORWARDS to the peer that owns the session) ───

/**
 * True if the given remote projectId should be federated: it's a remote agent,
 * the current user may see it, and outbound federation is configured. Callers
 * use this AFTER a local cwd resolution miss.
 */
async function shouldFederateRemote(projectId) {
    if (!isRemoteProjectId(projectId) || !outboundFederationEnabled()) return false;
    const sessionId = sessionIdFromProjectId(projectId);
    // Per-user visibility gate: never proxy for an agent this user can't see.
    return await isAgentCaptureAllowed(sessionId);
}

/** Forward a JSON/text federation request to the owning peer; relay the response. */
async function federateJsonResponse(res, sessionId, peerPathAndQuery) {
    const peer = await resolveSessionPeer(sessionId);
    if (!peer) return false;
    try {
        const upstream = await peerFetch(peer, peerPathAndQuery, {
            // 60s: a big file tree over a saturated mesh link needs headroom even
            // gzipped (the box uplink drops to ~140KB/s while an agent renders).
            signal: AbortSignal.timeout(60000),
            headers: { 'Accept-Encoding': 'gzip' },
        });
        const body = await upstream.text();
        res.status(upstream.status);
        const contentType = upstream.headers.get('content-type');
        if (contentType) res.setHeader('Content-Type', contentType);
        res.send(body);
    } catch (error) {
        if (!res.headersSent) {
            res.status(502).json({ error: `Peer file request failed: ${error.message}` });
        }
    }
    return true;
}

/** Forward a byte/range federation request to the owning peer; stream the response. */
async function federateBytesResponse(req, res, sessionId, peerPathAndQuery) {
    const peer = await resolveSessionPeer(sessionId);
    if (!peer) return false;
    try {
        const headers = {};
        if (req.headers.range) headers.Range = req.headers.range;
        const upstream = await peerFetch(peer, peerPathAndQuery, {
            headers,
            signal: AbortSignal.timeout(60000),
        });
        res.status(upstream.status);
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
            const v = upstream.headers.get(h);
            if (v) res.setHeader(h, v);
        }
        if (upstream.body) {
            Readable.fromWeb(upstream.body).pipe(res);
        } else {
            res.end();
        }
    } catch (error) {
        if (!res.headersSent) {
            res.status(502).json({ error: `Peer file stream failed: ${error.message}` });
        }
    }
    return true;
}

// Read file content endpoint
const mymuReadFileHandler = async (req, res) => {
    try {
        const { projectId } = req.params;
        const { filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        // Resolve the absolute project root via the DB-backed helper; the
        // caller passes the DB-assigned `projectId`, not a folder name.
        const projectRoot = await resolveProjectRootById(projectId);
        if (!projectRoot) {
            // Cross-host agent: forward the read to the peer that owns the session.
            if (await shouldFederateRemote(projectId)) {
                const sid = sessionIdFromProjectId(projectId);
                const forwarded = await federateJsonResponse(
                    res,
                    sid,
                    `/api/federation/file?session=${encodeURIComponent(sid)}&filePath=${encodeURIComponent(filePath)}`,
                );
                if (forwarded) return;
            }
            return res.status(404).json({ error: 'Project not found' });
        }

        // Handle both absolute and relative paths
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        const readOwner = ownerForPath(resolved);
        const content = readOwner
            ? (await readFileAsUser(readOwner, resolved)).toString('utf8')
            : await fsPromises.readFile(resolved, 'utf8');
        res.json({ content, path: resolved });
    } catch (error) {
        console.error('Error reading file:', error);
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File not found' });
        } else if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
};
app.get('/api/projects/:projectId/file', authenticateToken, mymuReadFileHandler);

// Serve raw file bytes for previews and downloads.
const mymuFileContentHandler = async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        // Projects are now addressed by DB `projectId`, resolved to their path here.
        const projectRoot = await resolveProjectRootById(projectId);
        if (!projectRoot) {
            // Cross-host agent: stream the bytes from the peer that owns the session.
            if (await shouldFederateRemote(projectId)) {
                const sid = sessionIdFromProjectId(projectId);
                const forwarded = await federateBytesResponse(
                    req,
                    res,
                    sid,
                    `/api/federation/files/content?session=${encodeURIComponent(sid)}&path=${encodeURIComponent(filePath)}`,
                );
                if (forwarded) return;
            }
            return res.status(404).json({ error: 'Project not found' });
        }

        // Match the text reader endpoint so callers can pass either project-relative
        // or absolute paths without changing how the bytes are served.
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Byte-serving (mime, HTTP Range, streaming) is shared with the
        // cross-host federation peer endpoint via serveFileBytes. `resolved` is
        // already jail-checked above.
        await serveFileBytes(req, res, resolved);
    } catch (error) {
        console.error('Error serving binary file:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: error.message });
        }
    }
};
app.get('/api/projects/:projectId/files/content', authenticateToken, mymuFileContentHandler);

// Serve a file the agent handed over to its user, for EVERY harness (cse_/
// session_ Claude, ocs_ OpenCode, cxs_ Codex, kms_ Kimi, vbs_ Vibe,
// ags_ Antigravity).
//
// A handed-over path may sit anywhere on disk (outside the project root), so the
// gate is the agent's OWN act of naming it in this session: a SendUserFile
// tool_use, or its own assistant message text (link target, file:// URL, bare
// path). See agent-handover.service.ts for the rules and the extra scoping of
// text hand-overs. Never authorized from user-authored text.
//
// Status contract: 200/206 bytes; 400 bad request; 403 {reason: not_handed_over
// | sensitive_path | not_a_file | other_user | unreadable}; 404 {reason: agent_not_found |
// gone}; 502 peer unreachable (cross-host Claude agent).
app.get('/api/projects/:projectId/delivered-file', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: filePath } = req.query;
        if (!filePath || typeof filePath !== 'string') {
            return res.status(400).json({ error: 'Missing file path', reason: 'missing_path' });
        }
        if (!isRemoteProjectId(projectId)) {
            return res.status(400).json({ error: 'Delivered files are a remote-agent feature', reason: 'not_an_agent' });
        }
        const sessionId = sessionIdFromProjectId(projectId);
        if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) {
            return res.status(404).json({ error: 'Agent not found', reason: 'agent_not_found' });
        }

        // A Claude agent running on ANOTHER host: the peer that owns it
        // authorizes the path from its own relay events and streams its own
        // bytes (never serve a same-named file from this host's disk). Live
        // harness sessions and sessions in this host's registry are local.
        const ownedHere = agentHandoverService.isLiveHarnessSession(sessionId) || Boolean(resolveLocalSession(sessionId));
        if (!ownedHere && (await shouldFederateRemote(projectId))) {
            const forwarded = await federateBytesResponse(
                req,
                res,
                sessionId,
                `/api/federation/delivered-file?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(filePath)}`,
            );
            if (forwarded) return;
        }

        const verdict = await agentHandoverService.resolveHandover(sessionId, filePath);
        await serveHandoverVerdict(req, res, verdict);
    } catch (error) {
        console.error('Error serving delivered file:', error);
        if (!res.headersSent) res.status(500).json({ error: error.message });
    }
});


// Save file content endpoint
app.put('/api/projects/:projectId/file', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { filePath, content } = req.body;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        if (content === undefined) {
            return res.status(400).json({ error: 'Content is required' });
        }

        // Projects are now addressed by DB `projectId`, resolved to their path here.
        const projectRoot = await resolveProjectRootById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Handle both absolute and relative paths
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Write the new content (as the owning linux user for foreign homes).
        const writeOwner = ownerForPath(resolved);
        if (writeOwner) {
            await overwriteFileAsUser(writeOwner, resolved, content);
        } else {
            await fsPromises.writeFile(resolved, content, 'utf8');
        }

        res.json({
            success: true,
            path: resolved,
            message: 'File saved successfully'
        });
    } catch (error) {
        console.error('Error saving file:', error);
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// MYMU: the stock UI fetches trees via the file-tree module route; remote
// agents' projects alias onto this remote-aware handler (locals fall through).
app.get('/api/file-tree/projects/:projectId/files', authenticateToken, (req, res, next) => {
    if (!String(req.params.projectId || '').startsWith('remote:')) return next();
    return mymuProjectFilesHandler(req, res);
});
app.get('/api/file-tree/projects/:projectId/file', authenticateToken, (req, res, next) => {
    if (!String(req.params.projectId || '').startsWith('remote:')) return next();
    return mymuReadFileHandler(req, res);
});
app.get('/api/file-tree/projects/:projectId/files/content', authenticateToken, (req, res, next) => {
    if (!String(req.params.projectId || '').startsWith('remote:')) return next();
    return mymuFileContentHandler(req, res);
});
// MYMU: remote agents' file-tree WRITES (upload / create / rename / delete). The
// stock file-tree module resolves a project root via a plain DB lookup that
// returns null for `remote:cse_` ids — so only READS were remote-aware (the GET
// overrides above). These mirror that: resolve the agent's cwd, jail every path
// to it, and — when the target lives in a mapped foreign user's home — perform
// the mutation AS that linux user (sudo, same mechanism as the reads). Local
// projects fall through to the stock module via next(). Response shapes match the
// module's service exactly so the web client's UI updates unchanged.
const isRemoteReq = (req) => String(req.params.projectId || '').startsWith('remote:');
const remoteFileUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, os.tmpdir()),
        filename: (req, file, cb) => cb(null, `upload-${Date.now()}-${Math.round(Math.random() * 1e9)}`),
    }),
    limits: { fileSize: 200 * 1024 * 1024, files: 20 },
});

app.post('/api/file-tree/projects/:projectId/files/upload', authenticateToken, (req, res, next) => {
    if (!isRemoteReq(req)) return next();
    remoteFileUpload.array('files', 20)(req, res, async (err) => {
        const cleanup = async () => {
            for (const f of (req.files || [])) { try { await fsPromises.unlink(f.path); } catch {} }
        };
        if (err) {
            await cleanup();
            if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File too large. Maximum size is 200MB.' });
            if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: 'Too many files. Maximum is 20 files.' });
            return res.status(500).json({ error: err.message });
        }
        try {
            const files = req.files || [];
            if (files.length === 0) return res.status(400).json({ error: 'No files provided' });
            const projectRoot = await resolveProjectRootById(req.params.projectId);
            if (!projectRoot) { await cleanup(); return res.status(404).json({ error: 'Project not found' }); }

            let relativePaths = [];
            if (req.body.relativePaths) { try { relativePaths = JSON.parse(req.body.relativePaths); } catch {} }
            const rawTarget = req.body.targetPath || '';
            const targetValidation = (!rawTarget || rawTarget === '.' || rawTarget === './')
                ? { valid: true, resolved: path.resolve(projectRoot) }
                : validatePathInProject(projectRoot, rawTarget);
            if (!targetValidation.valid) { await cleanup(); return res.status(403).json({ error: targetValidation.error }); }
            const targetDir = targetValidation.resolved;
            const owner = ownerForPath(targetDir);

            const uploaded = [];
            for (let i = 0; i < files.length; i += 1) {
                const f = files[i];
                const name = relativePaths[i] || f.originalname;
                const dest = validatePathInProject(projectRoot, path.join(targetDir, name));
                if (!dest.valid) { try { await fsPromises.unlink(f.path); } catch {} continue; }
                const destDir = path.dirname(dest.resolved);
                const baseName = path.basename(dest.resolved);
                if (owner) {
                    await mkdirAsUser(owner, destDir);
                    const data = await fsPromises.readFile(f.path);
                    const written = await writeFileAsUser(owner, destDir, baseName, data);
                    uploaded.push({ name: baseName, path: written, size: f.size, mimeType: f.mimetype });
                } else {
                    await fsPromises.mkdir(destDir, { recursive: true });
                    await fsPromises.copyFile(f.path, dest.resolved);
                    uploaded.push({ name: baseName, path: dest.resolved, size: f.size, mimeType: f.mimetype });
                }
                try { await fsPromises.unlink(f.path); } catch {}
            }

            const requested = Number.parseInt(req.body.requestedFileCount, 10);
            return res.json({
                success: true,
                files: uploaded,
                uploadedCount: uploaded.length,
                requestedFileCount: Number.isFinite(requested) && requested > 0 ? requested : files.length,
                targetPath: targetDir,
                message: `Uploaded ${uploaded.length} ${uploaded.length === 1 ? 'file' : 'files'} successfully`,
            });
        } catch (error) {
            await cleanup();
            if (error.code === 'EACCES') return res.status(403).json({ error: 'Permission denied' });
            console.error('[ERROR] Remote upload:', error.message);
            return res.status(500).json({ error: error.message });
        }
    });
});

app.post('/api/file-tree/projects/:projectId/files/create', authenticateToken, async (req, res, next) => {
    if (!isRemoteReq(req)) return next();
    try {
        const { name, type } = req.body;
        const parentPath = req.body.path || '';
        if (!name || !type) return res.status(400).json({ error: 'Name and type are required' });
        if (type !== 'file' && type !== 'directory') return res.status(400).json({ error: 'Invalid type' });
        if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') return res.status(400).json({ error: 'Invalid name' });
        const projectRoot = await resolveProjectRootById(req.params.projectId);
        if (!projectRoot) return res.status(404).json({ error: 'Project not found' });
        const v = validatePathInProject(projectRoot, parentPath ? path.join(parentPath, name) : name);
        if (!v.valid) return res.status(403).json({ error: v.error });
        const resolved = v.resolved;
        const label = type === 'file' ? 'File' : 'Directory';
        const owner = ownerForPath(resolved);
        if (owner) {
            if (await existsAsUser(owner, resolved)) return res.status(409).json({ error: `${label} already exists` });
            if (type === 'directory') await mkdirAsUser(owner, resolved);
            else { await mkdirAsUser(owner, path.dirname(resolved)); await writeFileAsUser(owner, path.dirname(resolved), path.basename(resolved), Buffer.alloc(0)); }
        } else {
            try { await fsPromises.access(resolved); return res.status(409).json({ error: `${label} already exists` }); } catch {}
            if (type === 'directory') await fsPromises.mkdir(resolved, { recursive: false });
            else { await fsPromises.mkdir(path.dirname(resolved), { recursive: true }); await fsPromises.writeFile(resolved, ''); }
        }
        return res.json({ success: true, path: resolved, name, type, message: `${label} created successfully` });
    } catch (error) {
        if (error.code === 'EACCES') return res.status(403).json({ error: 'Permission denied' });
        if (error.code === 'ENOENT') return res.status(404).json({ error: 'Parent directory not found' });
        console.error('[ERROR] Remote create:', error.message);
        return res.status(500).json({ error: error.message });
    }
});

app.put('/api/file-tree/projects/:projectId/files/rename', authenticateToken, async (req, res, next) => {
    if (!isRemoteReq(req)) return next();
    try {
        const { oldPath, newName } = req.body;
        if (!oldPath || !newName) return res.status(400).json({ error: 'oldPath and newName are required' });
        if (newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') return res.status(400).json({ error: 'Invalid name' });
        const projectRoot = await resolveProjectRootById(req.params.projectId);
        if (!projectRoot) return res.status(404).json({ error: 'Project not found' });
        const ov = validatePathInProject(projectRoot, oldPath);
        if (!ov.valid) return res.status(403).json({ error: ov.error });
        const resolvedOld = ov.resolved;
        const nv = validatePathInProject(projectRoot, path.join(path.dirname(resolvedOld), newName));
        if (!nv.valid) return res.status(403).json({ error: nv.error });
        const resolvedNew = nv.resolved;
        const owner = ownerForPath(resolvedOld);
        if (owner) {
            if (!(await existsAsUser(owner, resolvedOld))) return res.status(404).json({ error: 'File or directory not found' });
            if (await existsAsUser(owner, resolvedNew)) return res.status(409).json({ error: 'A file or directory with this name already exists' });
            await renameAsUser(owner, resolvedOld, resolvedNew);
        } else {
            try { await fsPromises.access(resolvedOld); } catch { return res.status(404).json({ error: 'File or directory not found' }); }
            try { await fsPromises.access(resolvedNew); return res.status(409).json({ error: 'A file or directory with this name already exists' }); } catch {}
            await fsPromises.rename(resolvedOld, resolvedNew);
        }
        return res.json({ success: true, oldPath: resolvedOld, newPath: resolvedNew, newName, message: 'Renamed successfully' });
    } catch (error) {
        if (error.code === 'EACCES') return res.status(403).json({ error: 'Permission denied' });
        console.error('[ERROR] Remote rename:', error.message);
        return res.status(500).json({ error: error.message });
    }
});

app.delete('/api/file-tree/projects/:projectId/files', authenticateToken, async (req, res, next) => {
    if (!isRemoteReq(req)) return next();
    try {
        const targetPath = req.body.path;
        if (!targetPath) return res.status(400).json({ error: 'Path is required' });
        const projectRoot = await resolveProjectRootById(req.params.projectId);
        if (!projectRoot) return res.status(404).json({ error: 'Project not found' });
        const v = validatePathInProject(projectRoot, targetPath);
        if (!v.valid) return res.status(403).json({ error: v.error });
        const resolved = v.resolved;
        if (resolved === path.resolve(projectRoot)) return res.status(403).json({ error: 'Cannot delete project root directory' });
        const owner = ownerForPath(resolved);
        if (owner) {
            if (!(await existsAsUser(owner, resolved))) return res.status(404).json({ error: 'File or directory not found' });
            const isDir = await isDirAsUser(owner, resolved);
            await removeAsUser(owner, resolved);
            return res.json({ success: true, path: resolved, type: isDir ? 'directory' : 'file', message: 'Deleted successfully' });
        }
        let stats;
        try { stats = await fsPromises.stat(resolved); } catch { return res.status(404).json({ error: 'File or directory not found' }); }
        if (stats.isDirectory()) await fsPromises.rm(resolved, { recursive: true, force: true });
        else await fsPromises.unlink(resolved);
        return res.json({ success: true, path: resolved, type: stats.isDirectory() ? 'directory' : 'file', message: 'Deleted successfully' });
    } catch (error) {
        if (error.code === 'EACCES') return res.status(403).json({ error: 'Permission denied' });
        console.error('[ERROR] Remote delete:', error.message);
        return res.status(500).json({ error: error.message });
    }
});

const mymuProjectFilesHandler = async (req, res) => {
    try {

        // Using fsPromises from import

        // Resolve the project's absolute path through the DB (projectId is the
        // primary key of the `projects` table after the identifier migration).
        // Lazy-loading contract: ?depth= bounds the walk (directories at the cutoff
        // come back `truncated: true`), ?path= re-roots the walk at a subdirectory
        // (jailed to the project root) so the client expands truncated dirs on
        // demand instead of paying for the whole tree up front.
        const depthRaw = Number.parseInt(String(req.query.depth ?? ''), 10);
        const treeDepth = Number.isFinite(depthRaw) ? Math.min(Math.max(depthRaw, 1), 10) : 10;
        const subPath = typeof req.query.path === 'string' ? req.query.path : '';

        const actualPath = await resolveProjectRootById(req.params.projectId);
        if (!actualPath) {
            // Cross-host agent: fetch the tree from the peer that owns the session.
            if (await shouldFederateRemote(req.params.projectId)) {
                const sid = sessionIdFromProjectId(req.params.projectId);
                const forwarded = await federateJsonResponse(
                    res,
                    sid,
                    `/api/federation/files?session=${encodeURIComponent(sid)}`
                        + `&depth=${treeDepth}${subPath ? `&path=${encodeURIComponent(subPath)}` : ''}`,
                );
                if (forwarded) return;
            }
            return res.status(404).json({ error: 'Project not found' });
        }

        let treeRoot = actualPath;
        if (subPath) {
            const validation = validatePathInProject(actualPath, subPath);
            if (!validation.valid) {
                return res.status(403).json({ error: validation.error });
            }
            treeRoot = validation.resolved;
        }

        // One-instance-per-host: a mapped foreign user's tree walks AS that user.
        const treeOwner = ownerForPath(treeRoot);
        if (treeOwner) {
            return res.json(await treeAsUser(treeOwner, treeRoot, treeDepth));
        }

        // Check if path exists
        try {
            await fsPromises.access(treeRoot);
        } catch (e) {
            return res.status(404).json({ error: `Project path not found: ${treeRoot}` });
        }

        const files = await getFileTree(treeRoot, treeDepth, 0, true);
        res.json(files);
    } catch (error) {
        console.error('[ERROR] File tree error:', error.message);
        res.status(500).json({ error: error.message });
    }
};
app.get('/api/projects/:projectId/files', authenticateToken, mymuProjectFilesHandler);

}
