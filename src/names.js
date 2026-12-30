// Finds names, addresses and other personal details with OpenAI Privacy Filter
// (Apache 2.0, https://github.com/openai/privacy-filter), run locally through Transformers.js.
// The regex rules in redact.js still run afterwards as a backup for record and claim numbers.

export const PRIVACY_MODEL = process.env.LOCAL_PLAYBOOKS_PRIVACY_MODEL || "openai/privacy-filter";

const TAGS = {
  private_person: "NAME",
  private_address: "ADDRESS",
  private_email: "EMAIL",
  private_phone: "PHONE",
  private_url: "URL",
  private_date: "DATE",
  account_number: "ID",
  secret: "SECRET",
};

/** Loads the model (downloads it on first use). Returns null if Transformers.js is not installed. */
export async function createNameDetector({ model = PRIVACY_MODEL, allowDownload = true,
  cacheDir = process.env.LOCAL_PLAYBOOKS_PRIVACY_CACHE, onProgress } = {}) {
  let tf;
  try {
    tf = await import("@huggingface/transformers");
  } catch {
    return null;
  }
  tf.env.allowRemoteModels = allowDownload;
  if (cacheDir) {
    // Some Transformers.js lookups ignore the per-call cache_dir, so set it globally too.
    // Offline, read the finished download directly as a local model folder.
    tf.env.cacheDir = cacheDir;
    if (!allowDownload) tf.env.localModelPath = cacheDir;
  }
  const classify = await tf.pipeline("token-classification", model, { dtype: "q4", device: "cpu",
    local_files_only: !allowDownload, ...(cacheDir ? {cache_dir: cacheDir} : {}), progress_callback: onProgress });
  const detect = (text) => classify(text, { aggregation_strategy: "simple" });
  detect.close = () => classify.dispose();
  return detect;
}

function splitByLines(text, max) {
  const parts = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if (cur && cur.length + line.length + 1 > max) {
      parts.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) parts.push(cur);
  return parts;
}

const escapeWord = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The model may return "Springfield IL" for "Springfield, IL", so spacing and punctuation can differ.
const escape = (s) => s.split(/[\s,;]+/).filter(Boolean).map(escapeWord).join("[\\s,;]+");
/** Matches a phrase as whole words only, so hiding "Loc" can never turn "Local" into "[NAME]al". */
export const wholeWords = (phrase) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(phrase)}(?![\\p{L}\\p{N}])`, "giu");

// Words on buttons and menus that the model sometimes mistakes for a name.
export const SCREEN_WORDS = new Set(("all local playbooks file edit view window help home search settings save submit cancel close open new next back " +
  "patient chart portal insurance payer request authorization status notes account login sign inbox sent drafts compose reply forward " +
  "sheet sheets docs doc drive calendar chrome google safari excel word outlook mail gmail epic teams slack zoom finder terminal claude " +
  "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december " +
  "relaunch upgrade " +
  "name first last email phone address date birth member provider doctor").split(" "));

/** "42" + "Lakeview Terrace" + "62704" side by side are one address, not three. */
function joinNeighbours(entities, text) {
  const out = [];
  for (const e of entities) {
    const last = out.at(-1), label = (x) => String(x.entity_group || x.entity || "").replace(/^[BIES]-/, "");
    const joined = last && label(last) === label(e) && /address|person/.test(label(e)) ? `${String(last.word).trim()} ${String(e.word).trim()}` : "";
    if (joined && new RegExp(escape(joined).replaceAll("[\\s,;]+", "[^\\S\\n,;]*[ ,;]+")).test(text)) out[out.length - 1] = { ...last, word: joined, score: Math.max(last.score ?? 1, e.score ?? 1) };
    else out.push(e);
  }
  return out;
}

/** Runs the detector and returns the private phrases found, as phrase -> tag. */
export async function findPrivatePhrases(text, detect, { maxChars = 4000, minScore = 0.5, allow = [], context = text, onPart } = {}) {
  const allowed = new Set([...SCREEN_WORDS, ...allow.flatMap((a) => a.toLowerCase().split(/[^\p{L}\p{N}]+/u))]);
  const found = new Map();
  const parts = splitByLines(text, maxChars);
  for (const [index, part] of parts.entries()) {
    onPart?.(index + 1, parts.length);
    for (const e of joinNeighbours(await detect(part), part)) {
      const label = String(e.entity_group || e.entity || "").replace(/^[BIES]-/, "");
      const tag = TAGS[label];
      const phrase = String(e.word || "").trim();
      if (!tag || phrase.length < 2 || (e.score ?? 1) < minScore) continue;
      if (/^\[[A-Z]+\]$/.test(phrase)) continue;
      let candidates = [phrase];
      if (!wholeWords(phrase).test(part)) {
        // The model returned part of a word. Hide the whole word, unless it is an ordinary screen word.
        candidates = [...new Set(part.match(new RegExp(`[\\p{L}\\p{N}'’-]*${escape(phrase)}[\\p{L}\\p{N}'’-]*`, "giu")) || [])];
        // Still not found as written: hide its distinctive words one by one rather than let it through.
        if (!candidates.length) candidates = phrase.split(/[^\p{L}\p{N}@.+-]+/u).filter((w) => w.length >= 4 && wholeWords(w).test(part));
      }
      for (const candidate of candidates) {
        // Five-digit procedure codes look like ZIP codes. Keep them: the steps need them.
        const code = /^(?:(?:CPT|HCPCS)\s*)?(\d{5})$/i.exec(candidate)?.[1];
        if (code && (tag === "ADDRESS" || tag === "ID") && new RegExp(`\\b(?:CPT|HCPCS|procedure|proc|code)\\b[^\\n\\d]{0,12}${code}\\b`, "i").test(context)) continue;
        // "Approved" is not a date.
        if (tag === "DATE" && !/\d/.test(candidate)) continue;
        const words = candidate.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
        if (tag === "NAME" && (words.length === 0 || words.every((w) => allowed.has(w)))) continue;
        found.set(candidate, tag);
      }
    }
  }
  return found;
}

/**
 * Checks each line by itself. In a long, messy text the model can miss a name that it finds easily
 * when the line stands alone. Alone, it is also quicker to call ordinary words private, so it has to be surer.
 */
export async function findInLines(lines, detect, { minScore = 0.8, onPart, ...options } = {}) {
  const found = new Map();
  const worth = lines.filter((l) => /\p{L}{2,}/u.test(l) && /[\p{Lu}@]/u.test(l));
  for (const [i, line] of worth.entries()) {
    if (i % 10 === 0) onPart?.(i + 1, worth.length);
    for (const [phrase, tag] of await findPrivatePhrases(line, detect, { ...options, minScore })) {
      // A bare number needs the text around it to be understood; the check of the whole text decides those.
      if (!/^\d{1,5}$/.test(phrase)) found.set(phrase, tag);
    }
  }
  return found;
}

/**
 * Replaces everything the detector finds. Each found phrase is replaced everywhere in the
 * text, so a name spotted once is also hidden where the model missed it.
 */
export async function redactNames(text, detect, options = {}) {
  const found = await findPrivatePhrases(text, detect, options);
  let out = text;
  let count = 0;
  // longest first, so "Jane Doe" is replaced before "Jane"
  for (const [phrase, tag] of [...found].sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(wholeWords(phrase), () => {
      count++;
      return `[${tag}]`;
    });
  }
  return { text: out, count };
}
