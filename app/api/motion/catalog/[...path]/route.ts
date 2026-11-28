import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { catalogFile } from '@/src/server/motion/catalog';

export const dynamic = 'force-dynamic';

const TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4' };

/** A catalog item's poster or preview loop, for the editor's Motion bin. Only images and MP4s inside the catalog folders are served. */
export async function GET(_request: Request, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const parts = (await context.params).path;
  const type = TYPES[path.extname(parts[parts.length - 1] ?? '').toLowerCase()];
  if (!type || parts.some((part) => !part || part === '..' || part.includes('\\'))) return new Response('Not found.', { status: 404 });
  const file = catalogFile(parts.join('/'));
  if (!file) return new Response('Not found.', { status: 404 });
  try { return new Response(await readFile(file), { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } }); }
  catch { return new Response('Not found.', { status: 404 }); }
}
