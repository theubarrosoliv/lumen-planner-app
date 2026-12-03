import { useCallback, useEffect, useRef, useState } from "react";

export type RecorderStatus = "idle" | "recording" | "unsupported";

const MAX_SECONDS = 30;
const TARGET_RATE = 16000;

export function isRecordingSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.MediaRecorder !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

/**
 * Records one short clip from the microphone with MediaRecorder.
 *
 * Deliberately NOT the browser's Web Speech API (SpeechRecognition): on
 * iPhone, in the app opened from the home-screen icon, that API starts
 * "listening" and never returns a result — which is why the first voice
 * feature looked stuck on "Ouvindo…". MediaRecorder + getUserMedia do work
 * there, so the raw audio is captured here and transcribed by the server.
 *
 * Stops on its own after MAX_SECONDS so a forgotten recording doesn't keep
 * the mic open or produce an oversized upload.
 */
export function useAudioRecorder() {
  const [status, setStatus] = useState<RecorderStatus>(() => (isRecordingSupported() ? "idle" : "unsupported"));
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);

  const release = useCallback(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recorderRef.current = null;
  }, []);

  useEffect(
    () => () => {
      if (recorderRef.current?.state === "recording") recorderRef.current.stop();
      release();
    },
    [release],
  );

  /** Starts recording; resolves with the finished clip once `stop()` is
   * called (or the time limit hits). Rejects if the mic can't be opened. */
  const start = useCallback(async (): Promise<Blob> => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;
    const recorder = new MediaRecorder(stream);
    recorderRef.current = recorder;
    const chunks: Blob[] = [];
    cancelledRef.current = false;

    const done = new Promise<Blob>((resolve) => {
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        release();
        setStatus("idle");
        // A cancelled recording resolves empty, which callers treat as "nothing to send".
        if (cancelledRef.current) return resolve(new Blob([]));
        resolve(new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || "audio/mp4" }));
      };
    });

    recorder.start();
    setStatus("recording");
    timerRef.current = window.setTimeout(() => {
      if (recorder.state === "recording") recorder.stop();
    }, MAX_SECONDS * 1000);
    return done;
  }, [release]);

  const stop = useCallback(() => {
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }, []);

  return { status, start, stop, cancel, maxSeconds: MAX_SECONDS };
}

/**
 * Re-encodes whatever the browser recorded (mp4/AAC on iPhone, webm/Opus on
 * Chrome) as 16 kHz mono 16-bit WAV, base64-encoded. WAV is the one format
 * the speech model accepts from every browser, and 16 kHz mono is plenty for
 * speech while keeping a 30 s clip around 1 MB.
 */
export async function blobToWavBase64(blob: Blob): Promise<string> {
  const Ctx: typeof AudioContext =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    void ctx.close();
  }

  const length = Math.max(1, Math.ceil(decoded.duration * TARGET_RATE));
  const offline = new OfflineAudioContext(1, length, TARGET_RATE);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  const rendered = await offline.startRendering();
  return bytesToBase64(encodeWav(rendered.getChannelData(0), TARGET_RATE));
}

export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
