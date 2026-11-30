import crypto from 'node:crypto';
import { config } from '../config/env.js';

export const CHUNKED_MAGIC = Buffer.from('PVENC1', 'ascii'); // 6 bytes
export const DEFAULT_CHUNK_SIZE = 262144; // 256 KB
export const HEADER_SIZE = 6 + 4 + 12; // 22 bytes: magic(6) + chunkSize(4) + baseNonce(12)
export const GCM_TAG_SIZE = 16;

function normalizeKey256(keyInput: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(keyInput)) {
    return Buffer.from(keyInput, 'hex');
  }
  return crypto.createHash('sha256').update(keyInput, 'utf8').digest();
}

export function generateRandomHexKey(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Deterministic encrypted byte length of a `PVENC1` payload for a given plaintext size. */
export function computeEncryptedSize(plainSize: number, chunkSize = DEFAULT_CHUNK_SIZE): number {
  if (plainSize <= 0) {
    return HEADER_SIZE + GCM_TAG_SIZE;
  }
  const chunks = Math.ceil(plainSize / chunkSize);
  return HEADER_SIZE + plainSize + chunks * GCM_TAG_SIZE;
}

/**
 * Encrypts sensitive credentials (like Pixiv refresh_token / cookie) using APP_SECRET from .env
 */
export function encryptCredential(plaintext: string): string {
  if (!plaintext) return '';
  const key = normalizeKey256(config.appSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts credentials encrypted by encryptCredential
 */
export function decryptCredential(payload: string): string {
  if (!payload) return '';
  if (!payload.startsWith('enc:v1:')) {
    return payload;
  }
  const parts = payload.split(':');
  if (parts.length !== 5) {
    throw new Error('Invalid encrypted credential format');
  }
  const [, , ivHex, tagHex, dataHex] = parts;
  const key = normalizeKey256(config.appSecret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function deriveChunkNonce(baseNonce: Buffer, chunkIndex: number): Buffer {
  const nonce = Buffer.from(baseNonce);
  const idxBuf = Buffer.alloc(8);
  idxBuf.writeBigUInt64BE(BigInt(chunkIndex), 0);
  for (let i = 0; i < 8; i++) {
    nonce[4 + i] ^= idxBuf[i];
  }
  return nonce;
}

/**
 * Encrypts a full buffer into PVENC1 chunked AES-256-GCM format.
 * Format: [PVENC1 (6B)][chunkSize (4B BE)][baseNonce (12B)] + N * [ciphertext + tag(16B)]
 */
export function encryptBufferChunked(
  plain: Buffer,
  keyHex: string,
  chunkSize = DEFAULT_CHUNK_SIZE
): Buffer {
  const key = normalizeKey256(keyHex);
  const baseNonce = crypto.randomBytes(12);
  const header = Buffer.alloc(HEADER_SIZE);
  CHUNKED_MAGIC.copy(header, 0);
  header.writeUInt32BE(chunkSize, 6);
  baseNonce.copy(header, 10);

  if (plain.length === 0) {
    // Encrypt one empty chunk so empty files are still authenticated
    const nonce = deriveChunkNonce(baseNonce, 0);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const ct = cipher.final();
    const tag = cipher.getAuthTag();
    return Buffer.concat([header, ct, tag]);
  }

  const parts: Buffer[] = [header];
  let offset = 0;
  let chunkIndex = 0;

  while (offset < plain.length) {
    const end = Math.min(offset + chunkSize, plain.length);
    const slice = plain.subarray(offset, end);
    const nonce = deriveChunkNonce(baseNonce, chunkIndex);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([cipher.update(slice), cipher.final()]);
    const tag = cipher.getAuthTag();
    parts.push(ct, tag);
    offset = end;
    chunkIndex++;
  }

  return Buffer.concat(parts);
}

/**
 * Decrypts a full PVENC1 buffer.
 */
export function decryptBufferChunked(encrypted: Buffer, keyHex: string): Buffer {
  if (encrypted.length < HEADER_SIZE + GCM_TAG_SIZE) {
    throw new Error('Encrypted buffer too short');
  }
  if (!encrypted.subarray(0, 6).equals(CHUNKED_MAGIC)) {
    throw new Error('Invalid PVENC1 magic header');
  }

  const key = normalizeKey256(keyHex);
  const chunkSize = encrypted.readUInt32BE(6);
  const baseNonce = encrypted.subarray(10, 22);
  const encChunkStride = chunkSize + GCM_TAG_SIZE;

  const out: Buffer[] = [];
  let offset = HEADER_SIZE;
  let chunkIndex = 0;

  while (offset < encrypted.length) {
    const end = Math.min(offset + encChunkStride, encrypted.length);
    const block = encrypted.subarray(offset, end);
    if (block.length < GCM_TAG_SIZE) {
      throw new Error(`Corrupted chunk ${chunkIndex}: missing auth tag`);
    }
    const ct = block.subarray(0, block.length - GCM_TAG_SIZE);
    const tag = block.subarray(block.length - GCM_TAG_SIZE);
    const nonce = deriveChunkNonce(baseNonce, chunkIndex);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    out.push(decipher.update(ct), decipher.final());
    offset = end;
    chunkIndex++;
  }

  return Buffer.concat(out);
}

/**
 * Decrypts a byte range [plainStart, plainEnd] (inclusive) from a PVENC1 buffer
 * or from a callback that fetches encrypted byte ranges.
 */
export async function decryptRangeChunked(
  totalPlainSize: number,
  plainStart: number,
  plainEnd: number,
  keyHex: string,
  chunkSize: number,
  fetchEncryptedRange: (encStart: number, encEnd: number) => Promise<Buffer>
): Promise<Buffer> {
  if (plainStart > plainEnd || plainStart >= totalPlainSize) {
    return Buffer.alloc(0);
  }

  const headerBuf = await fetchEncryptedRange(0, HEADER_SIZE - 1);
  if (!headerBuf.subarray(0, 6).equals(CHUNKED_MAGIC)) {
    throw new Error('Invalid PVENC1 header during range decrypt');
  }
  const actualChunkSize = headerBuf.readUInt32BE(6) || chunkSize;
  const baseNonce = headerBuf.subarray(10, 22);
  const encStride = actualChunkSize + GCM_TAG_SIZE;

  const startChunk = Math.floor(plainStart / actualChunkSize);
  const endChunk = Math.floor(plainEnd / actualChunkSize);

  const encStart = HEADER_SIZE + startChunk * encStride;
  const lastChunkPlainLen =
    endChunk === Math.floor((totalPlainSize - 1) / actualChunkSize)
      ? totalPlainSize - endChunk * actualChunkSize
      : actualChunkSize;
  const encEnd = HEADER_SIZE + endChunk * encStride + lastChunkPlainLen + GCM_TAG_SIZE - 1;

  const encData = await fetchEncryptedRange(encStart, encEnd);
  const key = normalizeKey256(keyHex);

  const decryptedChunks: Buffer[] = [];
  let relOffset = 0;

  for (let c = startChunk; c <= endChunk; c++) {
    const isLast = c === Math.floor((totalPlainSize - 1) / actualChunkSize);
    const cPlainLen = isLast ? totalPlainSize - c * actualChunkSize : actualChunkSize;
    const cEncLen = cPlainLen + GCM_TAG_SIZE;
    const block = encData.subarray(relOffset, relOffset + cEncLen);
    const ct = block.subarray(0, cPlainLen);
    const tag = block.subarray(cPlainLen, cEncLen);

    const nonce = deriveChunkNonce(baseNonce, c);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    decryptedChunks.push(decipher.update(ct), decipher.final());
    relOffset += cEncLen;
  }

  const combined = Buffer.concat(decryptedChunks);
  const sliceStart = plainStart - startChunk * actualChunkSize;
  const sliceEnd = sliceStart + (plainEnd - plainStart + 1);
  return combined.subarray(sliceStart, sliceEnd);
}
