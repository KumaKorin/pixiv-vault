import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { config } from '../config/env.js';
import { getSetting } from '../db/index.js';
import type { UgoiraFrame } from '../pixiv/client.js';

const execFileAsync = promisify(execFile);

export async function generateThumbnail(
  imageBuffer: Buffer,
  artworkId: string
): Promise<{ thumbPath: string; width?: number; height?: number }> {
  const sharpInst = sharp(imageBuffer);
  const meta = await sharpInst.metadata().catch(() => ({ width: undefined, height: undefined }));
  const thumbFile = `${artworkId}.webp`;
  const fullPath = path.join(config.dataDir, 'thumbs', thumbFile);

  await sharpInst
    .resize({ width: 480, withoutEnlargement: true })
    .webp({ quality: 80 })
    .toFile(fullPath);

  return {
    thumbPath: `thumbs/${thumbFile}`,
    width: meta.width,
    height: meta.height,
  };
}

export async function convertUgoiraToHevc(
  zipBuffer: Buffer,
  frames: UgoiraFrame[],
  artworkId: string,
  signal?: AbortSignal
): Promise<Buffer> {
  const workDir = path.join(config.dataDir, 'temp', `ugoira_${artworkId}_${Date.now()}`);
  await fs.mkdir(workDir, { recursive: true });

  try {
    const zip = new AdmZip(zipBuffer);
    zip.extractAllTo(workDir, true);

    const concatLines: string[] = ['ffconcat version 1.0'];
    for (const frame of frames) {
      const safeName = frame.file.replace(/'/g, "'\\''");
      concatLines.push(`file '${safeName}'`);
      concatLines.push(`duration ${(frame.delay / 1000).toFixed(4)}`);
    }
    if (frames.length > 0) {
      const last = frames[frames.length - 1].file.replace(/'/g, "'\\''");
      concatLines.push(`file '${last}'`);
    }

    const concatPath = path.join(workDir, 'ffconcat.txt');
    const outPath = path.join(workDir, `${artworkId}.mp4`);
    await fs.writeFile(concatPath, concatLines.join('\n'), 'utf8');

    const ffmpegBin = getSetting('ffmpeg_path', config.ffmpegPath) || 'ffmpeg';
    await execFileAsync(
      ffmpegBin,
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatPath,
        '-c:v',
        'libx265',
        '-tag:v',
        'hvc1',
        '-pix_fmt',
        'yuv420p',
        '-vf',
        'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-movflags',
        '+faststart',
        '-crf',
        '24',
        '-preset',
        'medium',
        outPath,
      ],
      { cwd: workDir, timeout: 120_000, signal }
    );

    return await fs.readFile(outPath);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
