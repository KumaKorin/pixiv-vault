import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Project root: P:\Projects\Program\pixiv-vault
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
export const DATA_DIR = path.resolve(PROJECT_ROOT, process.env.DATA_DIR || 'data');
export const ENV_PATH = process.env.DATA_DIR
  ? path.join(DATA_DIR, '.env')
  : path.join(PROJECT_ROOT, '.env');

function ensureEnvFile(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Load root .env first if present, then DATA_DIR/.env
  const rootEnv = path.join(PROJECT_ROOT, '.env');
  if (fs.existsSync(rootEnv)) dotenv.config({ path: rootEnv });

  let content = '';
  if (fs.existsSync(ENV_PATH)) {
    content = fs.readFileSync(ENV_PATH, 'utf8');
  }

  const parsed = dotenv.parse(content);
  const lines: string[] = content ? content.split(/\r?\n/) : [];
  let updated = false;

  if (!process.env.APP_SECRET && (!parsed.APP_SECRET || parsed.APP_SECRET.trim() === '')) {
    const secret = crypto.randomBytes(32).toString('hex');
    const filtered = lines.filter((line) => !line.trim().startsWith('APP_SECRET='));
    filtered.push(`APP_SECRET=${secret}`);
    content = filtered.join('\n').replace(/\n+$/, '') + '\n';
    updated = true;
  }

  if (!process.env.PORT && !parsed.PORT) {
    const filtered = content.split(/\r?\n/).filter((line) => !line.trim().startsWith('PORT='));
    filtered.push('PORT=3721');
    content = filtered.join('\n').replace(/\n+$/, '') + '\n';
    updated = true;
  }

  if (!process.env.LOG_LEVEL && !parsed.LOG_LEVEL) {
    const filtered = content.split(/\r?\n/).filter((line) => !line.trim().startsWith('LOG_LEVEL='));
    filtered.push('LOG_LEVEL=warn');
    content = filtered.join('\n').replace(/\n+$/, '') + '\n';
    updated = true;
  }

  if (!fs.existsSync(ENV_PATH) || updated) {
    fs.writeFileSync(ENV_PATH, content, 'utf8');
  }

  dotenv.config({ path: ENV_PATH });
}

ensureEnvFile();

export const config = {
  port: Number(process.env.PORT || 3721),
  host: process.env.HOST || '0.0.0.0',
  logLevel: process.env.LOG_LEVEL || 'warn',
  appSecret: process.env.APP_SECRET!,
  dataDir: DATA_DIR,
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  passport: {
    enabledEnv: process.env.PASSPORT_ENABLED, // '1' | '0' | undefined
    apiBase: (process.env.PASSPORT_API_BASE || 'https://passport.miaomc.cn/api/v1')
      .trim()
      .replace(/\/+$/, ''),
    appId: (process.env.PASSPORT_APP_ID || '').trim(),
    appSecret: (process.env.PASSPORT_APP_SECRET || '').trim(),
    callbackUrl: (process.env.PASSPORT_CALLBACK_URL || '').trim(),
    allowedSubjects: (process.env.PASSPORT_ALLOWED_SUBJECTS || '').trim(),
  },
};

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'thumbs'), { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'local-storage'), { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'temp'), { recursive: true });
