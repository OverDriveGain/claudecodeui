/**
 * Fit a photo to what an agent's model accepts as an image block, in the
 * browser, before upload: long edge at most 2000 px, at most 3.5 MB. The same
 * rule the phone apps use. A model refuses an image block above about 5 MB or
 * 8000 px (2000 px once a conversation carries many images), so a camera photo
 * sent as it is uploads fine and then fails at the agent.
 *
 * Only still images are touched. GIF (may be animated) and SVG pass through, as
 * does anything the browser cannot decode (e.g. HEIC outside Safari) and every
 * image that already fits.
 */
export const PHOTO_MAX_EDGE = 2000;
export const PHOTO_MAX_BYTES = 3_500_000;
const JPEG_QUALITIES = [0.85, 0.7, 0.55, 0.4];
const UNTOUCHED = new Set(['image/gif', 'image/svg+xml']);

/** Target size for a w×h image: scaled down to the edge limit, never up. */
export function fittedSize(width: number, height: number, maxEdge = PHOTO_MAX_EDGE): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (!(longEdge > maxEdge)) return { width, height };
  const scale = maxEdge / longEdge;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** True when a file is a still image this module may re-encode. */
export function isFittablePhoto(file: { type?: string }): boolean {
  const type = (file.type || '').toLowerCase();
  return type.startsWith('image/') && !UNTOUCHED.has(type);
}

const jpegName = (name: string) => `${name.replace(/\.[^./\\]+$/, '') || 'photo'}.jpg`;

const toJpeg = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));

/** The file to send for a picked file: the fitted JPEG, or the file itself. */
export async function fitPhotoForAgent(file: File): Promise<File> {
  if (!isFittablePhoto(file) || typeof createImageBitmap !== 'function') return file;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const target = fittedSize(bitmap.width, bitmap.height);
    const fitsAlready = target.width === bitmap.width && target.height === bitmap.height
      && file.size <= PHOTO_MAX_BYTES;
    if (fitsAlready) return file;
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const context = canvas.getContext('2d');
    if (!context) return file;
    // JPEG has no transparency: put the picture on white, not on black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, target.width, target.height);
    context.drawImage(bitmap, 0, 0, target.width, target.height);
    let best: Blob | null = null;
    for (const quality of JPEG_QUALITIES) {
      const blob = await toJpeg(canvas, quality);
      if (!blob) continue;
      best = blob;
      if (blob.size <= PHOTO_MAX_BYTES) break;
    }
    if (!best) return file;
    return new File([best], jpegName(file.name), { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}
