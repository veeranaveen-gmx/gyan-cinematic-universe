import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

/**
 * Audio work done in code, never by a model: measuring a take, converting it to the delivered MP3, fitting a line to
 * its shot without changing pitch, and normalising uploaded recordings. ffmpeg comes from the ffmpeg-static package,
 * so the same binary runs on a laptop and in the container.
 */

const require = createRequire(import.meta.url);
/** FFMPEG_PATH overrides; else the bundled binary; else an ffmpeg on the PATH (when the package's download failed). */
const FFMPEG: string = (() => {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const p = require('ffmpeg-static') as string | null;
    if (p && existsSync(p)) return p;
  } catch {
    // fall through to the system binary
  }
  return 'ffmpeg';
})();

/** The most a line is sped up to fit its shot; beyond this it is flagged to the creator instead. */
export const MAX_FIT_FACTOR = 1.15;

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
}

/** Reads a RIFF/WAVE header. Returns null for anything else. */
export function wavInfo(bytes: Uint8Array): WavInfo | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 12 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let fmt: { sampleRate: number; channels: number; bitsPerSample: number } | null = null;
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4);
    let size = b.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      fmt = {
        channels: b.readUInt16LE(offset + 10),
        sampleRate: b.readUInt32LE(offset + 12),
        bitsPerSample: b.readUInt16LE(offset + 22),
      };
    } else if (id === 'data' && fmt) {
      // Streaming writers may leave the size as 0 or 0xFFFFFFFF; the rest of the file is the data then.
      if (size === 0 || size === 0xffffffff || offset + 8 + size > b.length) size = b.length - offset - 8;
      const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
      return { ...fmt, durationSec: bytesPerSecond ? size / bytesPerSecond : 0 };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Wraps raw 16-bit little-endian PCM (audio/L16) in a WAV header. */
export function pcmToWav(pcm: Uint8Array, sampleRate = 24_000, channels = 1): Uint8Array {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.byteLength, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.from(pcm)]));
}

/** Any provider answer as a WAV: a WAV stays as it is, raw L16 PCM gets a header (rate read from the MIME type). */
export function asWav(audio: Uint8Array, mimeType: string): Uint8Array {
  if (wavInfo(audio)) return audio;
  const rate = Number(/rate=(\d+)/i.exec(mimeType)?.[1] ?? 24_000);
  return pcmToWav(audio, rate);
}

/** Runs ffmpeg with stdin and stdout as pipes. Rejects with ffmpeg's last lines of stderr on failure. */
export function ffmpeg(args: string[], input: Uint8Array, timeoutMs = 60_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => err.push(d));
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else
        reject(
          new Error(`ffmpeg failed (${code}): ${Buffer.concat(err).toString().trim().split('\n').slice(-3).join(' ')}`),
        );
    });
    p.stdin.on('error', () => undefined);
    p.stdin.end(Buffer.from(input));
  });
}

/** The delivered file: MP3, mono, 24 kHz, 128 kbps. */
export function wavToMp3(wav: Uint8Array): Promise<Buffer> {
  return ffmpeg(
    ['-f', 'wav', '-i', 'pipe:0', '-ac', '1', '-codec:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', 'pipe:1'],
    wav,
  );
}

/** Speeds a take up by `factor` without changing its pitch (ffmpeg atempo). */
export function fitTempo(wav: Uint8Array, factor: number): Promise<Buffer> {
  return ffmpeg(['-f', 'wav', '-i', 'pipe:0', '-filter:a', `atempo=${factor.toFixed(4)}`, '-f', 'wav', 'pipe:1'], wav);
}

/** Any uploaded recording as WAV, 16-bit PCM, 24 kHz, mono: the format Google's voice replication expects. */
export function normaliseRecording(bytes: Uint8Array): Promise<Buffer> {
  return ffmpeg(
    ['-i', 'pipe:0', '-ac', '1', '-ar', '24000', '-sample_fmt', 's16', '-f', 'wav', 'pipe:1'],
    bytes,
    120_000,
  );
}

export interface FitResult {
  wav: Uint8Array;
  durationSec: number;
  fitted: boolean;
  fitsShot: boolean;
}

/**
 * Makes a take fit its shot when it is a little long: up to MAX_FIT_FACTOR faster, pitch unchanged. A take that would
 * need more is left as it is and reported as not fitting, for the creator to decide.
 */
export async function fitToShot(wav: Uint8Array, shotSec: number): Promise<FitResult> {
  const info = wavInfo(wav);
  const duration = info?.durationSec ?? 0;
  if (duration <= shotSec) return { wav, durationSec: duration, fitted: false, fitsShot: true };
  const factor = duration / shotSec;
  if (factor > MAX_FIT_FACTOR) return { wav, durationSec: duration, fitted: false, fitsShot: false };
  const faster = new Uint8Array(await fitTempo(wav, factor * 1.01));
  const d = wavInfo(faster)?.durationSec ?? duration / factor;
  return { wav: faster, durationSec: d, fitted: true, fitsShot: d <= shotSec };
}
