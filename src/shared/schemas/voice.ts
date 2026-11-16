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
export const VoiceText = z.object({ kind: z.enum(['partial', 'final', 'refined', 'done']), text: z.string().max(8000) });
export type VoiceStatus = z.infer<typeof VoiceStatus>;
export type VoiceText = z.infer<typeof VoiceText>;
