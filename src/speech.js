// Turns a spoken description into text on this computer (Whisper, through Transformers.js).
export const SPEECH_MODEL = process.env.LOCAL_PLAYBOOKS_SPEECH_MODEL || "onnx-community/whisper-base";
let loading = null;

/** Whisper invents a word or two when given silence, so silence is never sent to it. */
export function isSilent(samples) {
  let loudest = 0;
  for (let i = 0; i < samples.length; i += 1600) { // a tenth of a second at a time
    let sum = 0; const part = samples.subarray(i, i + 1600);
    for (const v of part) sum += v * v;
    loudest = Math.max(loudest, Math.sqrt(sum / part.length));
  }
  return loudest < 0.004;
}

export async function transcribe(samples, { cacheDir, onProgress } = {}) {
  if (isSilent(samples)) return "";
  loading ??= (async () => {
    const tf = await import("@huggingface/transformers");
    tf.env.allowRemoteModels = true; // downloaded once (about 80 MB), then read from cacheDir
    if (cacheDir) tf.env.cacheDir = cacheDir;
    return tf.pipeline("automatic-speech-recognition", SPEECH_MODEL, { dtype: "q8", device: "cpu", ...(cacheDir ? { cache_dir: cacheDir } : {}), progress_callback: onProgress });
  })();
  let speech;
  try { speech = await loading; } catch (error) { loading = null; throw error; }
  const { text } = await speech(samples, { chunk_length_s: 30, stride_length_s: 5 });
  // Whisper writes notes like [BLANK_AUDIO] or (silence) when nobody speaks.
  return text.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}
