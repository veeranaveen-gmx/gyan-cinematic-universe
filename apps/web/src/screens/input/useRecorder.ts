import { useCallback, useEffect, useRef, useState } from 'react';

export const WAVE_BARS = 48;
/** Keeps a recording well under the 50 MB audio limit. */
const MAX_RECORDING_SEC = 10 * 60;
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];

export type RecorderState = 'idle' | 'starting' | 'recording' | 'unsupported';

function supported(): boolean {
  return typeof window !== 'undefined' && 'MediaRecorder' in window && !!navigator.mediaDevices?.getUserMedia;
}

function pickMime(): string | undefined {
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m));
}

/** Records a voice note with MediaRecorder and reports input levels for the waveform. */
export function useRecorder(onDone: (blob: Blob, fileName: string) => void) {
  const [state, setState] = useState<RecorderState>(() => (supported() ? 'idle' : 'unsupported'));
  const [levels, setLevels] = useState<number[]>(() => Array(WAVE_BARS).fill(0));
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => () => cleanup.current?.(), []);

  const stop = useCallback(() => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  }, []);

  const start = useCallback(async () => {
    if (state !== 'idle') return;
    setError(null);
    setState('starting');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      const name = (e as { name?: string }).name;
      setError(
        name === 'NotAllowedError'
          ? 'Microphone access is blocked. Allow it in your browser settings, or upload a file instead.'
          : name === 'NotFoundError'
            ? 'No microphone was found. Upload a file instead.'
            : 'We couldn’t start the microphone. Upload a file instead.',
      );
      setState('idle');
      return;
    }

    const mimeType = pickMime();
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    recorder.current = rec;
    const chunks: Blob[] = [];
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const startedAt = Date.now();

    const tick = setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += ((v - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / samples.length);
      setLevels((prev) => [...prev.slice(1), Math.min(1, rms * 4)]);
      const secs = (Date.now() - startedAt) / 1000;
      setElapsed(secs);
      if (secs >= MAX_RECORDING_SEC) rec.stop();
    }, 100);

    const release = () => {
      clearInterval(tick);
      stream.getTracks().forEach((t) => t.stop());
      void audio.close().catch(() => undefined);
      recorder.current = null;
    };
    cleanup.current = () => {
      rec.ondataavailable = null;
      rec.onstop = null;
      if (rec.state !== 'inactive') rec.stop();
      release();
    };

    rec.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
    rec.onstop = () => {
      release();
      cleanup.current = null;
      setState('idle');
      setLevels(Array(WAVE_BARS).fill(0));
      const type = (rec.mimeType || mimeType || 'audio/webm').split(';')[0] ?? 'audio/webm';
      const blob = new Blob(chunks, { type });
      if (blob.size === 0) {
        setError('Nothing was recorded. Try again.');
        return;
      }
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      onDoneRef.current(blob, `voice-note-${stamp}.${ext}`);
    };
    rec.start(1000);
    setElapsed(0);
    setState('recording');
  }, [state]);

  return { state, levels, elapsed, error, start, stop };
}
