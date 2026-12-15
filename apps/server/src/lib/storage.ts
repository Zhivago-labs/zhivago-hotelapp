import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Storage } from '@google-cloud/storage';
import { BASE_URL } from './env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const bucketName = process.env['GCS_BUCKET_NAME'];
const localUploadsDir = path.join(__dirname, '..', '..', 'uploads');

// Sem GCS_BUCKET_NAME (dev local) os uploads vão pro disco, servidos pelo /uploads/ estático do
// Fastify (ver server.ts). Com a var definida (produção, Cloud Run) vão pro bucket do GCS — o
// Cloud Run tem filesystem efêmero, então gravar em disco lá se perde a cada reinício.
const storage = bucketName ? new Storage() : null;
export const uploadBaseUrl = bucketName ? `https://storage.googleapis.com/${bucketName}` : `${BASE_URL}/uploads`;

if (!storage) {
  console.warn(
    '⚠️  GCS_BUCKET_NAME não definido — uploads vão para o disco local (uploads/). Não use isso em produção no Cloud Run.'
  );
}

export async function saveUpload(buffer: Buffer, filename: string, contentType: string): Promise<string> {
  if (storage && bucketName) {
    await storage.bucket(bucketName).file(filename).save(buffer, { contentType, resumable: false });
  } else {
    await fs.writeFile(path.join(localUploadsDir, filename), buffer);
  }
  return `${uploadBaseUrl}/${filename}`;
}

/** Aceita apenas o nome de capa emitido pelo uploader para esta empresa, no armazenamento ativo. */
export async function ownsStoredCover(url: string, organizationId: string): Promise<boolean> {
  const filename = url.slice(url.lastIndexOf('/') + 1);
  const prefix = `showcase-cover-${organizationId}-`;
  if (url !== `${uploadBaseUrl}/${filename}` || !filename.startsWith(prefix) || !/^\d+\.webp$/.test(filename.slice(prefix.length))) return false;
  if (storage && bucketName) return (await storage.bucket(bucketName).file(filename).exists())[0];
  try {
    return (await fs.stat(path.join(localUploadsDir, filename))).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
