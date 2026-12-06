/** Voice recordings attached to shift notes: the stored type always comes from the bytes, never from what the client declared. */
const startsWith = (content: Buffer, bytes: number[], offset = 0) => content.length >= offset + bytes.length && bytes.every((byte, index) => content[offset + index] === byte);

export interface DetectedAudio { contentType: string; extension: string; }

/**
 * Recognises the formats the clients produce: AAC in MP4/M4A (iOS, Android, Safari MediaRecorder), Opus in WebM
 * (Chrome, Firefox) and Ogg, plus WAV, MP3 and raw AAC. Anything else is refused.
 */
export function detectAudio(content: Buffer): DetectedAudio | undefined {
  if (content.length < 16) return undefined;
  if (startsWith(content, [0x66, 0x74, 0x79, 0x70], 4)) return { contentType: "audio/mp4", extension: "m4a" }; // ....ftyp
  if (startsWith(content, [0x1a, 0x45, 0xdf, 0xa3])) return { contentType: "audio/webm", extension: "webm" }; // EBML
  if (startsWith(content, [0x4f, 0x67, 0x67, 0x53])) return { contentType: "audio/ogg", extension: "ogg" }; // OggS
  if (startsWith(content, [0x52, 0x49, 0x46, 0x46]) && startsWith(content, [0x57, 0x41, 0x56, 0x45], 8)) return { contentType: "audio/wav", extension: "wav" }; // RIFF....WAVE
  if (startsWith(content, [0x49, 0x44, 0x33])) return { contentType: "audio/mpeg", extension: "mp3" }; // ID3
  if (content[0] === 0xff && ((content[1] ?? 0) & 0xf6) === 0xf0) return { contentType: "audio/aac", extension: "aac" }; // ADTS
  if (content[0] === 0xff && ((content[1] ?? 0) & 0xe0) === 0xe0) return { contentType: "audio/mpeg", extension: "mp3" }; // MPEG frame sync
  return undefined;
}
