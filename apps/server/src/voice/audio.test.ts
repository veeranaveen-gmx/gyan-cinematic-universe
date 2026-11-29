import { describe, expect, it } from 'vitest';
import { asWav, fitToShot, MAX_FIT_FACTOR, pcmToWav, wavInfo, wavToMp3 } from './audio.js';

/** A tone of `sec` seconds, 24 kHz mono 16-bit, as real-looking speech-length audio. */
function tone(sec: number): Uint8Array {
  const rate = 24_000;
  const pcm = Buffer.alloc(Math.round(sec * rate) * 2);
  for (let i = 0; i < pcm.length / 2; i++)
    pcm.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 8000), i * 2);
  return pcmToWav(new Uint8Array(pcm), rate);
}

describe('audio in code', () => {
  it('reads a WAV length and wraps raw PCM from the provider', () => {
    expect(wavInfo(tone(2))).toMatchObject({ sampleRate: 24_000, channels: 1, bitsPerSample: 16 });
    expect(wavInfo(tone(2))!.durationSec).toBeCloseTo(2, 3);
    const raw = tone(1).slice(44);
    expect(wavInfo(asWav(raw, 'audio/L16;codec=pcm;rate=24000'))!.durationSec).toBeCloseTo(1, 3);
    expect(wavInfo(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('converts a take to MP3', async () => {
    const mp3 = await wavToMp3(tone(1.5));
    // An MP3 frame sync or an ID3 tag at the start.
    expect(mp3[0] === 0xff || mp3.toString('ascii', 0, 3) === 'ID3').toBe(true);
    expect(mp3.length).toBeGreaterThan(1000);
  });

  it('fits a slightly long line to its shot without changing pitch, and flags one that is far too long', async () => {
    const ok = await fitToShot(tone(2), 4);
    expect(ok).toMatchObject({ fitted: false, fitsShot: true });
    const long = await fitToShot(tone(4.4), 4);
    expect(long.fitted).toBe(true);
    expect(long.fitsShot).toBe(true);
    expect(long.durationSec).toBeLessThanOrEqual(4);
    const tooLong = await fitToShot(tone(4 * MAX_FIT_FACTOR + 1), 4);
    expect(tooLong).toMatchObject({ fitted: false, fitsShot: false });
  });
});
