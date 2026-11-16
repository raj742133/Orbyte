// Voice dictation contracts. Audio is 16 kHz mono 16-bit PCM, base64 in small chunks. Nothing is saved or sent anywhere:
// recognition is on-device (sherpa-onnx in a utility process) and the transcript only goes into the composer for the user to edit.
import { z } from 'zod';

export const VoiceEmpty = z.object({}).strict();
export const VoiceStatus = z.object({
  /** missing: models not downloaded; downloading; ready: can start; listening. */
  state: z.enum(['missing', 'downloading', 'ready', 'listening']),
  /** Total download size in bytes, for the consent prompt. */
  downloadBytes: z.number().int(),
  receivedBytes: z.number().int(),
  error: z.string().max(300).nullable(),
});
export const VoiceAudio = z.object({ pcm: z.string().max(90_000) }).strict();
export const VoiceText = z.object({ kind: z.enum(['partial', 'final', 'refined', 'done', 'notice']), text: z.string().max(8000) });
/** Model download progress, streamed from main. Byte counts are of verified-while-streaming data; `file` is the one in flight. */
export const VoiceProgress = z.object({
  state: z.enum(['downloading', 'done', 'error', 'cancelled']),
  file: z.string().max(120),
  fileReceived: z.number().int().nonnegative(),
  fileTotal: z.number().int().nonnegative(),
  received: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  error: z.string().max(300).nullable(),
});
export type VoiceProgress = z.infer<typeof VoiceProgress>;
export type VoiceStatus = z.infer<typeof VoiceStatus>;
export type VoiceText = z.infer<typeof VoiceText>;
