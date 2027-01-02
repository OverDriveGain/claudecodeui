import { useState, useCallback, useRef } from 'react';
import { AlertCircle, Download, FileText, ExternalLink, Loader2 } from 'lucide-react';

import { authenticatedFetch } from '@/shared/api';
import { hostForProject } from '@/utils/remoteHosts';
import { readDeliveredFileRefusal, SERVER_UNREACHABLE, UNPLAYABLE_HERE } from '@/utils/deliveredFileError';

type FileDeliveryContentProps = {
  /** Absolute file paths the agent delivered (SendUserFile `files`). */
  files: string[];
  /** Optional human caption the agent attached. */
  caption?: string;
  /** DB/remote project id used to resolve + stream the bytes (agent's cwd is the root). */
  projectId?: string | null;
};

// Same key the auth context stores the session token under.
const AUTH_TOKEN_STORAGE_KEY = 'auth-token';

const basename = (p: string) => p.split('/').filter(Boolean).pop() || p;
const extOf = (p: string) => (basename(p).split('.').pop() || '').toLowerCase();

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'oga']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);

type MediaKind = 'image' | 'audio' | 'video' | 'other';
const kindOf = (p: string): MediaKind => {
  const ext = extOf(p);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  return 'other';
};

/**
 * Build an authenticated streaming URL for the delivered-file endpoint. Media
 * elements (<img>/<audio>/<video>) can't set an Authorization header, so the
 * token rides as a query param — the auth middleware accepts ?token= — letting
 * the browser stream the bytes natively (with Range for audio/video seeking),
 * with no manual blob download. Same approach the file-tree VideoViewer uses.
 */
function streamUrl(projectId: string, path: string): string {
  // Multi-host: an agent surfaced by a connected peer host streams from THAT
  // host (absolute URL + its token) — the bytes live on the peer's disk.
  const host = hostForProject(projectId);
  const token = host ? host.token : localStorage.getItem(AUTH_TOKEN_STORAGE_KEY) || '';
  const params = new URLSearchParams({ path });
  if (token) params.set('token', token);
  return `${host ? host.url : ''}/api/projects/${encodeURIComponent(projectId)}/delivered-file?${params.toString()}`;
}

/**
 * Renders a `SendUserFile` delivery inline: images show directly, audio/video get
 * players, everything is viewable without a manual download. The agent uploads
 * the blob to claude.ai (we never see those bytes), but the delivered path is on
 * the agent's host under its cwd, so MyMu streams it through the authenticated
 * delivered-file endpoint (host-local, or proxied to the owning peer for a
 * cross-host agent). A download button is always available as a fallback.
 */
export function FileDeliveryContent({ files, caption, projectId }: FileDeliveryContentProps) {
  const [busy, setBusy] = useState<string | null>(null);
  // Per-path error count. A media element that errors gets remounted with a
  // cache-busted URL (a transient stream drop used to kill the player for good —
  // "video shows, then hides"); only after repeated failures do we fall back to
  // the download-only row.
  const MAX_PREVIEW_ATTEMPTS = 3;
  const [previewAttempts, setPreviewAttempts] = useState<Record<string, number>>({});
  const previewAttemptsRef = useRef<Record<string, number>>({});

  // Per-path reason a file could not be shown or fetched, in plain words.
  const [failures, setFailures] = useState<Record<string, string>>({});
  const setFailure = useCallback((path: string, text: string | null) => {
    setFailures((prev) => {
      if (text === null) {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      }
      return prev[path] === text ? prev : { ...prev, [path]: text };
    });
  }, []);

  // A media element only says "error". Ask the server for one byte to learn
  // why: a refusal comes back as JSON with a reason (shown at once, no point
  // retrying); a served file that still fails is a transient drop (retry) and,
  // after the retries, a format this browser cannot play.
  const markPreviewFailed = useCallback((path: string) => {
    const attempt = (previewAttemptsRef.current[path] ?? 0) + 1;
    previewAttemptsRef.current = { ...previewAttemptsRef.current, [path]: attempt };
    setPreviewAttempts(previewAttemptsRef.current);
    if (!projectId) return;
    void (async () => {
      try {
        const res = await fetch(streamUrl(projectId, path), { headers: { Range: 'bytes=0-0' } });
        if (!res.ok) {
          setFailure(path, await readDeliveredFileRefusal(res));
          previewAttemptsRef.current = { ...previewAttemptsRef.current, [path]: MAX_PREVIEW_ATTEMPTS };
          setPreviewAttempts(previewAttemptsRef.current);
        } else if (attempt >= MAX_PREVIEW_ATTEMPTS) {
          setFailure(path, UNPLAYABLE_HERE);
        }
      } catch {
        setFailure(path, SERVER_UNREACHABLE);
      }
    })();
  }, [projectId, setFailure]);

  // Fetch the bytes once (authenticated) for a forced download that keeps the
  // original filename — inline previews stream via the URL directly.
  const handleDownload = useCallback(
    async (path: string) => {
      if (!projectId) {
        setFailure(path, 'No project context — cannot fetch this file.');
        return;
      }
      setFailure(path, null);
      setBusy(path);
      try {
        // Through the host that owns the agent (another signed-in account), like the inline players.
        const res = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/delivered-file?path=${encodeURIComponent(path)}`, {}, hostForProject(projectId));
        if (!res.ok) {
          setFailure(path, await readDeliveredFileRefusal(res));
          return;
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = basename(path);
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch {
        // Network/CORS throw — no Response.
        setFailure(path, SERVER_UNREACHABLE);
      } finally {
        setBusy(null);
      }
    },
    [projectId, setFailure],
  );

  if (!Array.isArray(files) || files.length === 0) return null;

  return (
    <div className="space-y-2">
      {caption ? <div className="text-xs text-muted-foreground">{caption}</div> : null}
      {files.map((path) => {
        const name = basename(path);
        const kind = projectId ? kindOf(path) : 'other';
        const attempts = previewAttempts[path] ?? 0;
        const canPreview = kind !== 'other' && attempts < MAX_PREVIEW_ATTEMPTS;
        // Bump the URL on each retry so the media element actually refetches
        // instead of replaying its cached failure.
        const baseUrl = projectId ? streamUrl(projectId, path) : '';
        const url = baseUrl && attempts > 0 ? `${baseUrl}&retry=${attempts}` : baseUrl;

        return (
          <div key={path} className="overflow-hidden rounded-md border border-border bg-card">
            {/* Inline preview */}
            {canPreview && kind === 'image' && (
              <a href={url} target="_blank" rel="noopener noreferrer" className="block bg-black/5 dark:bg-white/5">
                <img
                  key={url}
                  src={url}
                  alt={name}
                  loading="lazy"
                  onError={() => markPreviewFailed(path)}
                  className="mx-auto max-h-80 w-auto max-w-full object-contain"
                />
              </a>
            )}
            {canPreview && kind === 'video' && (
              <video
                key={url}
                src={url}
                controls
                preload="metadata"
                onError={() => markPreviewFailed(path)}
                className="max-h-80 w-full bg-black"
              >
                Your browser does not support the video tag.
              </video>
            )}
            {canPreview && kind === 'audio' && (
              <div className="px-2.5 pt-2">
                <audio key={url} src={url} controls preload="metadata" onError={() => markPreviewFailed(path)} className="w-full">
                  Your browser does not support the audio element.
                </audio>
              </div>
            )}

            {/* Name + actions row */}
            <div className="flex items-center gap-2 px-2.5 py-2">
              <FileText className="h-4 w-4 flex-shrink-0 text-primary" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-foreground" title={path}>
                {name}
              </span>
              {url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open in new tab"
                  aria-label={`Open ${name}`}
                  className="flex-shrink-0 rounded p-1 text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ExternalLink className="h-4 w-4" />
                </a>
              ) : null}
              <button
                type="button"
                title="Download"
                aria-label={`Download ${name}`}
                disabled={busy === path}
                onClick={() => handleDownload(path)}
                className="flex-shrink-0 rounded p-1 text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                {busy === path ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              </button>
            </div>
            {failures[path] ? (
              <div data-file-failure className="flex items-start gap-1.5 border-t border-border px-2.5 py-1.5 text-xs text-destructive">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                <span>{failures[path]}</span>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
