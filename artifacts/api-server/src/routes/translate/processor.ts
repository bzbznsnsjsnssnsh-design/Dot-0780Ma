import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, unlink } from "fs/promises";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { readdirSync } from "fs";
import { createReadStream } from "fs";
import { logger } from "../../lib/logger.js";
import { updateJob, getJob, type StoredSentence } from "./jobs.js";
import { synthesizeEdgeTTS, EDGE_TTS_VOICES } from "./edge-tts.js";
import { hasCookies, getCookiesPath } from "./cookies.js";
import OpenAI from "openai";

const execFileAsync = promisify(execFile);

const workspaceRoot = join(homedir(), "workspace");
const pythonLibsPath = join(workspaceRoot, ".pythonlibs", "bin");
if (!process.env.PATH?.includes(pythonLibsPath)) {
  process.env.PATH = `${pythonLibsPath}:${process.env.PATH || ""}`;
}

function discoverNixBin(pkgPattern: string): string | null {
  try {
    const nixStore = "/nix/store";
    const entries = readdirSync(nixStore);
    const matches = entries
      .filter((e) => e.includes(pkgPattern) && !e.includes("python") && !e.includes("-dist"))
      .sort()
      .reverse();
    for (const match of matches) {
      const binDir = `${nixStore}/${match}/bin`;
      if (existsSync(binDir)) return binDir;
    }
  } catch {}
  return null;
}

const ytDlpBinDir = discoverNixBin("yt-dlp");
if (ytDlpBinDir && !process.env.PATH?.includes(ytDlpBinDir)) {
  process.env.PATH = `${ytDlpBinDir}:${process.env.PATH || ""}`;
  logger.info({ ytDlpBinDir }, "Added yt-dlp to PATH");
}

// ─────────────────────────────────────────────────────────────────────────────
// الثوابت
// ─────────────────────────────────────────────────────────────────────────────
const SEGMENT_DURATION = 60;

// حدود atempo — نرفع الحد الأدنى إلى 0.85 لتجنب التمطيط القبيح
// ونبقي الحد الأقصى 2.1 كما تريد لكن نعوّض بتسريع Edge TTS أولاً
const MIN_ATEMPO = 0.85;
const MAX_ATEMPO = 2.1;

// إذا كانت نسبة السرعة المطلوبة أكبر من هذا الحد، نسرّع TTS مباشرة
// بدل الاعتماد على atempo وحده
const TTS_SPEED_THRESHOLD = 1.3;  // 30% أسرع → ابدأ بتسريع TTS

// الحد الأقصى للسرعة التي يدعمها Edge TTS (200% = 2.0×)
const MAX_TTS_RATE = 1.8;  // نبقيها 1.8 لأن 2.0 يشوّه الصوت

// ─────────────────────────────────────────────────────────────────────────────
// تحويل الأرقام للعربية
// ─────────────────────────────────────────────────────────────────────────────
function numberToArabicWords(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 999_999) return String(Math.round(n));
  const whole = Math.floor(n);
  const ones  = ["صفر","واحد","اثنان","ثلاثة","أربعة","خمسة","ستة","سبعة","ثمانية","تسعة",
                  "عشرة","أحد عشر","اثنا عشر","ثلاثة عشر","أربعة عشر","خمسة عشر",
                  "ستة عشر","سبعة عشر","ثمانية عشر","تسعة عشر"];
  const tens  = ["","","عشرون","ثلاثون","أربعون","خمسون","ستون","سبعون","ثمانون","تسعون"];
  const huns  = ["","مائة","مئتان","ثلاثمائة","أربعمائة","خمسمائة","ستمائة","سبعمائة","ثمانمائة","تسعمائة"];

  function toWords(x: number): string {
    if (x === 0) return "";
    if (x < 20)  return ones[x];
    if (x < 100) { const t = Math.floor(x/10), o = x%10; return o > 0 ? `${ones[o]} و${tens[t]}` : tens[t]; }
    if (x < 1000) { const h = Math.floor(x/100), r = x%100; return r > 0 ? `${huns[h]} و${toWords(r)}` : huns[h]; }
    const th = Math.floor(x/1000), r = x%1000;
    const thWord = th===1 ? "ألف" : th===2 ? "ألفان" : th<=10 ? `${ones[th]} آلاف` : `${toWords(th)} ألف`;
    return r > 0 ? `${thWord} و${toWords(r)}` : thWord;
  }
  return whole === 0 ? "صفر" : toWords(whole);
}

function prepareTextForTTS(text: string): string {
  return text
    .replace(/\b(\d+(?:\.\d+)?)\b/g, (match) => {
      const num = parseFloat(match);
      if (Number.isInteger(num) && num >= 0 && num < 1_000_000) {
        return numberToArabicWords(num);
      }
      return match;
    })
    .replace(/[()[\]{}]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI
// ─────────────────────────────────────────────────────────────────────────────
function isOpenAIConfigured(): boolean {
  const key = process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "";
  return key.length > 10 && key !== "dummy";
}

const openai = new OpenAI({
  baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || "https://api.openai.com/v1",
  apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "dummy",
});

// ─────────────────────────────────────────────────────────────────────────────
// خريطة الصوت لكل جملة
// ─────────────────────────────────────────────────────────────────────────────
const sentenceAudioMap = new Map<string, Map<number, string>>();

export function getSentenceAudioPath(jobId: string, idx: number): string | undefined {
  return sentenceAudioMap.get(jobId)?.get(idx);
}

export { EDGE_TTS_VOICES as TTS_VOICES };

export type TranslationEngine = "openai" | "google" | "pollinations";

interface ProcessOptions {
  jobId: string;
  videoUrl: string;
  startTime: number;
  voice: string;
  translationEngine?: TranslationEngine;
  forceAudioExtraction?: boolean;
  whisperModel?: string;   // ← جديد: يمكن للواجهة تحديد النموذج
}

interface WhisperWord {
  word: string;
  start: number;
  end: number;
}

interface WhisperSentence {
  start: number;
  end: number;
  text: string;
  words?: WhisperWord[];
  lang?: string;   // ← جديد: اللغة المكتشفة من Whisper
}

function cleanYouTubeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") {
      return `https://youtu.be${u.pathname}`;
    }
    const newParams = new URLSearchParams();
    if (u.searchParams.has("v")) newParams.set("v", u.searchParams.get("v")!);
    u.search = newParams.toString();
    return u.toString();
  } catch {
    return url;
  }
}

function toHHMMSS(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// تنزيل الصوت
// ─────────────────────────────────────────────────────────────────────────────
async function downloadAudioSegment(
  videoUrl: string,
  startTime: number,
  outputPath: string,
  cookiesArgs: string[]
): Promise<void> {
  const endTime = startTime + SEGMENT_DURATION + 2;
  const sectionArg = `*${toHHMMSS(startTime)}-${toHHMMSS(endTime)}`;
  const tmpOut = outputPath.replace(/\.mp3$/, "_seg.%(ext)s");
  const tmpMp3 = outputPath.replace(/\.mp3$/, "_seg.mp3");

  let lastErr: Error | null = null;
  let downloaded = false;

  for (const clientArgs of [
    ["--extractor-args", "youtube:player_client=mweb,android"],
    ["--extractor-args", "youtube:player_client=tv,ios"],
    [],
  ]) {
    try {
      await execFileAsync("yt-dlp", [
        "-f", "bestaudio[ext=m4a]/bestaudio/best",
        "-x", "--audio-format", "mp3", "--audio-quality", "5",
        "--download-sections", sectionArg,
        "--force-keyframes-at-cuts",
        "-o", tmpOut,
        "--no-playlist",
        "--no-check-certificates",
        "--no-part",
        ...clientArgs,
        ...cookiesArgs,
        videoUrl,
      ], { timeout: 120_000 });
      downloaded = true;
      break;
    } catch (e: any) {
      lastErr = e;
      logger.warn({ err: e?.message?.slice(0,200) }, "yt-dlp section download attempt failed");
    }
  }

  if (!downloaded) {
    logger.info("Falling back to full download + ffmpeg trim");
    const tmpFull = outputPath.replace(/\.mp3$/, "_full.%(ext)s");
    const tmpFullMp3 = outputPath.replace(/\.mp3$/, "_full.mp3");
    let fallbackErr: Error | null = null;

    for (const clientArgs of [
      ["--extractor-args", "youtube:player_client=mweb,android"],
      ["--extractor-args", "youtube:player_client=tv,ios"],
      [],
    ]) {
      try {
        await execFileAsync("yt-dlp", [
          "-f", "bestaudio[ext=m4a]/bestaudio/best",
          "-x", "--audio-format", "mp3", "--audio-quality", "5",
          "-o", tmpFull,
          "--no-playlist",
          "--no-check-certificates",
          "--no-part",
          ...clientArgs,
          ...cookiesArgs,
          videoUrl,
        ], { timeout: 300_000 });
        downloaded = true;
        break;
      } catch (e: any) {
        fallbackErr = e;
      }
    }

    if (!downloaded) {
      const msg = (fallbackErr?.message ?? "") + (((fallbackErr as any)?.stderr) ?? "") +
                  (lastErr?.message ?? "");
      if (msg.includes("Sign in") || msg.includes("bot") || msg.includes("403")) {
        throw new Error("يوتيوب يطلب تسجيل الدخول. يرجى إضافة الكوكيز من قسم 'كوكيز يوتيوب'.");
      }
      throw new Error(`فشل تنزيل الصوت: ${msg.slice(0, 200)}`);
    }

    await execFileAsync("ffmpeg", [
      "-ss", String(startTime),
      "-t", String(SEGMENT_DURATION),
      "-i", tmpFullMp3,
      "-ar", "16000", "-ac", "1",
      "-f", "mp3", "-y",
      outputPath,
    ], { timeout: 60_000 });

    try { await unlink(tmpFullMp3); } catch {}
    return;
  }

  await execFileAsync("ffmpeg", [
    "-i", tmpMp3,
    "-ar", "16000", "-ac", "1",
    "-f", "mp3", "-y",
    outputPath,
  ], { timeout: 60_000 });

  try { await unlink(tmpMp3); } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// مدة الصوت
// ─────────────────────────────────────────────────────────────────────────────
async function getAudioDuration(audioPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "quiet",
      "-print_format", "json",
      "-show_streams",
      audioPath,
    ], { timeout: 10_000 });
    const info = JSON.parse(stdout);
    const dur = parseFloat(info?.streams?.[0]?.duration ?? "0");
    return isNaN(dur) ? 0 : dur;
  } catch {
    return 0;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// atempo — مع دعم السلسلة للنسب الكبيرة
// ─────────────────────────────────────────────────────────────────────────────
async function applyAtempo(inputPath: string, rate: number, outputPath: string): Promise<void> {
  const clamped = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rate));
  let filterStr: string;
  if (clamped > 2.0) {
    const half = Math.sqrt(clamped);
    filterStr = `atempo=${half.toFixed(4)},atempo=${half.toFixed(4)}`;
  } else if (clamped < 0.5) {
    // atempo لا يدعم أقل من 0.5، نسلسل فلترين
    filterStr = `atempo=0.707,atempo=0.707`;
  } else {
    filterStr = `atempo=${clamped.toFixed(4)}`;
  }
  await execFileAsync("ffmpeg", [
    "-i", inputPath,
    "-filter:a", filterStr,
    "-y", outputPath,
  ], { timeout: 30_000 });
}

// ─────────────────────────────────────────────────────────────────────────────
// Whisper
// ─────────────────────────────────────────────────────────────────────────────
const whisperScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "whisper_local.py"
);

let localWhisperReady = false;
const python3Bin = join(workspaceRoot, ".pythonlibs", "bin", "python3");

async function transcribeLocalWhisperJSON(
  audioPath: string,
  modelSize = "small",   // ← تغيير الافتراضي من tiny إلى small
  forceLang?: string
): Promise<WhisperSentence[]> {
  const pyBin = existsSync(python3Bin) ? python3Bin : "python3";

  const args = [whisperScriptPath, audioPath, modelSize, "--json"];
  if (forceLang) args.push("--lang", forceLang);

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      pyBin,
      args,
      { timeout: 300_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = (err as any)?.code ?? 0;
        if (err && code !== 2) {
          reject(Object.assign(err, { stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      }
    );
  });

  if (stderr) logger.info({ stderr: stderr.slice(0, 800) }, "Whisper pipeline log");

  localWhisperReady = true;

  const raw = stdout.trim();
  if (!raw || raw === "[]") {
    throw new Error("لم يُكتشف كلام في هذا المقطع");
  }

  try {
    return JSON.parse(raw) as WhisperSentence[];
  } catch {
    throw new Error("خطأ في تحليل نتائج Whisper");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// الترجمة — مع دعم السياق للجمل المجاورة
// ─────────────────────────────────────────────────────────────────────────────
async function translateWithGoogle(text: string, _context?: string): Promise<string> {
  // نترجم الجملة مباشرة — إرسال السياق مع [TARGET]: يُترجَم بدوره ويُلوّث النتيجة
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=${encodeURIComponent(text)}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  });
  if (!response.ok) throw new Error(`Google Translate: ${response.status}`);
  const data = await response.json() as any[][];
  let result = "";
  if (Array.isArray(data?.[0])) {
    for (const part of data[0]) {
      if (Array.isArray(part) && part[0]) result += part[0];
    }
  }
  if (!result.trim()) throw new Error("Google Translate returned empty result");
  return result.trim();
}

async function translateWithPollinations(text: string, context?: string): Promise<string> {
  // الـ system prompt — يُلزم الإخراج العربي دائماً بشكل صريح
  const systemPrompt = `You are an expert Arabic translator and text editor. Your ONLY job is to output polished, natural Arabic text.

RULES (NEVER break these):
- Output MUST always be in Arabic, regardless of the input language.
- Do NOT output in English or any other language.
- Do NOT explain, comment, or add notes.
- Do NOT add titles or headings.
- Return ONLY the final Arabic text.

YOUR TASK:
1. Translate the input text into natural, fluent Arabic.
2. Fix all spelling and grammar errors in the Arabic output.
3. Rewrite with professional, clear, and natural Arabic phrasing — no awkward or literal translation.
4. Preserve the full original meaning — do not add or remove information.
5. If the input text is unclear or garbled, infer the most logical meaning and express it in clean Arabic.
6. Keep sentences well-organized and logically ordered.`;

  const userContent = context
    ? `Context (previous sentences — for understanding only, do NOT translate them):\n"${context}"\n\nText to translate:\n"""\n${text}\n"""\n\nOutput the Arabic translation only:`
    : `Text to translate:\n"""\n${text}\n"""\n\nOutput the Arabic translation only:`;

  // نجرب موديلات متعددة بالترتيب — إذا حُظر واحد ننتقل للتالي
  const models = ["openai", "claude", "mistral", "openai-mini", "llama"];

  for (const model of models) {
    try {
      const response = await fetch("https://text.pollinations.ai/openai", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user",   content: userContent },
          ],
          temperature: 0.2,
          seed: Math.floor(Math.random() * 1000),
        }),
        signal: AbortSignal.timeout(35_000),
      });

      if (!response.ok) {
        logger.warn({ model, status: response.status }, "Pollinations model failed, trying next");
        continue;
      }

      const data = await response.json() as any;
      const result: string = data?.choices?.[0]?.message?.content ?? "";
      if (result.trim()) return result.trim();

    } catch (err) {
      logger.warn({ model, err }, "Pollinations model error, trying next");
    }
  }

  throw new Error("Pollinations: all models failed");
}

async function translateWithOpenAI(text: string, context?: string): Promise<string> {
  const systemPrompt = `You are an expert Arabic translator and text editor. Your ONLY job is to output polished, natural Arabic text.

RULES (NEVER break these):
- Output MUST always be in Arabic, regardless of the input language.
- Do NOT output in English or any other language.
- Do NOT explain, comment, or add notes.
- Do NOT add titles or headings.
- Return ONLY the final Arabic text.

YOUR TASK:
1. Translate the input text into natural, fluent Arabic.
2. Fix all spelling and grammar errors in the Arabic output.
3. Rewrite with professional, clear, and natural Arabic phrasing — no awkward or literal translation.
4. Preserve the full original meaning — do not add or remove information.
5. If the input text is unclear or garbled, infer the most logical meaning and express it in clean Arabic.
6. Keep sentences well-organized and logically ordered.`;

  const userContent = context
    ? `Context (previous sentences — for understanding only, do NOT translate them):\n"${context}"\n\nText to translate:\n"""\n${text}\n"""\n\nOutput the Arabic translation only:`
    : `Text to translate:\n"""\n${text}\n"""\n\nOutput the Arabic translation only:`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user",   content: userContent },
    ],
    max_completion_tokens: 1024,
  });
  return response.choices[0]?.message?.content?.trim() ?? text;
}

// ── دالة اختبار مكشوفة للـ API ──
export async function testTranslate(text: string, engine: string): Promise<string> {
  switch (engine) {
    case "google":      return translateWithGoogle(text);
    case "pollinations": return translateWithPollinations(text);
    case "openai":       return translateWithOpenAI(text);
    default:             return translateWithPollinations(text);
  }
}

async function translateText(
  text: string,
  engine: TranslationEngine,
  jobId: string,
  context?: string   // ← السياق: الجمل السابقة مدمجة كنص
): Promise<string> {
  switch (engine) {
    case "google":
      return translateWithGoogle(text, context);
    case "pollinations":
      try {
        return await translateWithPollinations(text, context);
      } catch {
        logger.info({ jobId }, "Pollinations failed, falling back to Google");
        return translateWithGoogle(text, context);
      }
    case "openai":
    default:
      if (isOpenAIConfigured()) {
        return translateWithOpenAI(text, context);
      }
      return translateWithGoogle(text, context);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// معلومات الفيديو
// ─────────────────────────────────────────────────────────────────────────────
export async function getVideoInfo(videoUrl: string): Promise<{ title: string | null }> {
  try {
    const safeUrl = cleanYouTubeUrl(videoUrl);
    const { stdout } = await execFileAsync("yt-dlp", [
      "--print", "%(title)s",
      "--no-playlist",
      "--no-check-certificates",
      "--socket-timeout", "10",
      safeUrl,
    ], { timeout: 20_000 });
    const title = stdout.trim();
    return { title: title || null };
  } catch {
    return { title: null };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// حد التزامن — يمنع إرسال أكثر من N طلب TTS في نفس الوقت
// ─────────────────────────────────────────────────────────────────────────────
async function runWithConcurrencyLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined) break;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

// ─────────────────────────────────────────────────────────────────────────────
// معالجة جملة واحدة
// ─────────────────────────────────────────────────────────────────────────────
async function processSentence(
  jobId: string,
  ws: WhisperSentence,
  i: number,
  totalCount: number,
  voice: string,
  translationEngine: TranslationEngine,
  tmpDir: string,
  perSentenceMap: Map<number, string>,
  completedCountRef: { value: number },
  contextText?: string   // ← السياق من الجمل السابقة
): Promise<void> {
  try {
    // حالة: جاري الترجمة
    const j1 = getJob(jobId);
    if (j1?.sentences) {
      j1.sentences[i] = { ...j1.sentences[i], sentenceStatus: "translating" };
      updateJob(jobId, { sentences: [...j1.sentences] });
    }

    const arabicText = await translateText(ws.text, translationEngine, jobId, contextText);

    // حالة: جاري TTS
    const j2 = getJob(jobId);
    if (j2?.sentences) {
      j2.sentences[i] = { ...j2.sentences[i], arabicText, sentenceStatus: "tts" };
      updateJob(jobId, { sentences: [...j2.sentences] });
    }

    const ttsRaw   = join(tmpDir, `${jobId}-s${i}-raw.mp3`);
    const ttsFinal = join(tmpDir, `${jobId}-s${i}-final.mp3`);

    const ttsText = prepareTextForTTS(arabicText);

    // ── حساب السرعة الذكية ──────────────────────────────────────────────────
    // الخطة: نحسب أولاً بسرعة 1.0، ثم نقرر هل نسرّع TTS أو atempo أو كليهما
    const originalDuration = Math.max(0.5, ws.end - ws.start);

    // TTS أولاً بسرعة 1.0 لقياس مدته الطبيعية
    let ttsOk = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await synthesizeEdgeTTS(ttsText, voice, 1.0, ttsRaw);
        if (existsSync(ttsRaw)) { ttsOk = true; break; }
      } catch (ttsErr: any) {
        logger.warn({ jobId, i, attempt, err: ttsErr?.message }, "TTS attempt failed");
        if (attempt < 4) {
          // تأخير تصاعدي مع jitter عشوائي لتجنب thundering herd
          const baseDelay = 1500 * Math.pow(2, attempt);
          const jitter = Math.random() * 800;
          await new Promise(r => setTimeout(r, baseDelay + jitter));
        }
      }
    }
    if (!ttsOk) throw new Error("فشل توليد الصوت بعد 5 محاولات");

    const ttsDurationNatural = await getAudioDuration(ttsRaw);
    if (ttsDurationNatural <= 0) throw new Error("ملف الصوت فارغ");

    const rawRatio = ttsDurationNatural / originalDuration;

    logger.info({ jobId, i, originalDuration, ttsDurationNatural, rawRatio }, "Smart speed calculation");

    let usedPath = ttsRaw;
    let finalTtsRate = 1.0;
    let finalAtempoRate = 1.0;

    if (rawRatio > TTS_SPEED_THRESHOLD) {
      // ── الحالة: الترجمة أطول من الأصل بأكثر من 30% ──────────────────────
      // استراتيجية ذكية: قسّم العبء بين TTS وatempo بدل تحميل أحدهما كل الضغط

      if (rawRatio <= MAX_TTS_RATE) {
        // يمكن حله بـ TTS فقط — أنظف صوت
        finalTtsRate = Math.min(MAX_TTS_RATE, rawRatio);
        finalAtempoRate = 1.0;

        // أعد توليد TTS بالسرعة الصحيحة
        try { await unlink(ttsRaw); } catch {}
        let rettsOk = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await synthesizeEdgeTTS(ttsText, voice, finalTtsRate, ttsRaw);
            if (existsSync(ttsRaw)) { rettsOk = true; break; }
          } catch (e: any) {
            if (attempt < 4) {
              const baseDelay = 1500 * Math.pow(2, attempt);
              const jitter = Math.random() * 800;
              await new Promise(r => setTimeout(r, baseDelay + jitter));
            }
          }
        }
        if (!rettsOk) throw new Error("فشل توليد الصوت بالسرعة المطلوبة");
        usedPath = ttsRaw;

      } else {
        // النسبة عالية جداً: استخدم TTS بأقصى سرعة ثم atempo للباقي
        finalTtsRate = MAX_TTS_RATE;
        // نسبة atempo المتبقية بعد تسريع TTS
        finalAtempoRate = Math.min(MAX_ATEMPO, rawRatio / MAX_TTS_RATE);

        try { await unlink(ttsRaw); } catch {}
        let rettsOk = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await synthesizeEdgeTTS(ttsText, voice, finalTtsRate, ttsRaw);
            if (existsSync(ttsRaw)) { rettsOk = true; break; }
          } catch (e: any) {
            if (attempt < 4) {
              const baseDelay = 1500 * Math.pow(2, attempt);
              const jitter = Math.random() * 800;
              await new Promise(r => setTimeout(r, baseDelay + jitter));
            }
          }
        }
        if (!rettsOk) throw new Error("فشل توليد الصوت بالسرعة المطلوبة");

        // طبّق atempo للضبط الدقيق
        if (finalAtempoRate > 1.04) {
          try {
            await applyAtempo(ttsRaw, finalAtempoRate, ttsFinal);
            if (existsSync(ttsFinal)) {
              usedPath = ttsFinal;
              try { await unlink(ttsRaw); } catch {}
            }
          } catch (atempoErr: any) {
            logger.warn({ jobId, i, err: atempoErr?.message }, "atempo failed, using raw TTS");
            usedPath = ttsRaw;
          }
        } else {
          usedPath = ttsRaw;
        }
      }

    } else if (rawRatio < MIN_ATEMPO && rawRatio > 0) {
      // ── الحالة: الترجمة أقصر من الأصل (نادر لكن ممكن) ───────────────────
      // أضف صمت في النهاية بدل تمطيط الصوت
      const silenceDuration = originalDuration - ttsDurationNatural;
      if (silenceDuration > 0.2) {
        try {
          await execFileAsync("ffmpeg", [
            "-i", ttsRaw,
            "-af", `apad=pad_dur=${silenceDuration.toFixed(3)}`,
            "-y", ttsFinal,
          ], { timeout: 30_000 });
          if (existsSync(ttsFinal)) {
            usedPath = ttsFinal;
            try { await unlink(ttsRaw); } catch {}
          }
        } catch {
          usedPath = ttsRaw; // مهم نفسه
        }
      }
    }

    // نحسب المدة مرة واحدة قبل قراءة حالة الـ job لتجنب stale references
    const finalDuration = await getAudioDuration(usedPath);

    perSentenceMap.set(i, usedPath);
    completedCountRef.value++;

    // قراءة حالة الـ job بعد آخر await — لضمان الحصول على أحدث نسخة
    const j3 = getJob(jobId);
    if (j3?.sentences) {
      j3.sentences[i] = {
        videoStart:      ws.start,
        videoEnd:        ws.end,
        arabicText,
        audioStart:      0,
        audioEnd:        finalDuration,
        audioUrl:        `/api/translate/sentence-audio/${jobId}/${i}`,
        audioDuration:   finalDuration,
        sentenceStatus:  "completed",
        originalDuration,
        ttsDuration:     finalDuration,
        speedRatio:      finalTtsRate * finalAtempoRate,
      };
      updateJob(jobId, {
        sentences: [...j3.sentences],
        progress:  `✅ ${completedCountRef.value}/${totalCount} جملة جاهزة`,
      });
    }

  } catch (err: any) {
    logger.warn({ jobId, i, err: err?.message }, "Sentence failed");
    const j = getJob(jobId);
    if (j?.sentences) {
      j.sentences[i] = { ...j.sentences[i], sentenceStatus: "failed" };
      updateJob(jobId, { sentences: [...j.sentences] });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// المعالج الرئيسي للقسم
// ─────────────────────────────────────────────────────────────────────────────
export async function processVideoSegment(options: ProcessOptions): Promise<void> {
  const {
    jobId,
    videoUrl,
    startTime,
    voice,
    translationEngine = "google",
    whisperModel = "small",   // ← افتراضي small بدل tiny
  } = options;

  const tmpDir = await mkdtemp(join(tmpdir(), "vt-"));
  const audioInputPath = join(tmpDir, `${jobId}-input.mp3`);

  const perSentenceMap = new Map<number, string>();
  sentenceAudioMap.set(jobId, perSentenceMap);

  try {
    const cookiesAvailable = await hasCookies();
    const cookiesArgs = cookiesAvailable ? ["--cookies", getCookiesPath()] : [];
    const safeUrl = cleanYouTubeUrl(videoUrl);

    const engineLabel =
      translationEngine === "google"       ? "Google Translate" :
      translationEngine === "pollinations" ? "Pollinations AI"  : "OpenAI GPT";

    logger.info({ jobId, startTime, translationEngine, whisperModel }, "Starting processing");

    // ── الخطوة 1: تنزيل الصوت ───────────────────────────────────────────────
    updateJob(jobId, { status: "processing", progress: "⬇️ تنزيل الصوت من الفيديو..." });
    await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
    if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

    // ── الخطوة 2: Whisper ────────────────────────────────────────────────────
    const firstRun = !localWhisperReady;
    const modelLabel = whisperModel === "small" ? "small (دقيق)" :
                       whisperModel === "medium" ? "medium (أدق)" :
                       whisperModel === "tiny"   ? "tiny (سريع)" : whisperModel;

    updateJob(jobId, {
      progress: firstRun
        ? `🎙️ تحميل نموذج Whisper ${modelLabel} (مرة واحدة فقط)...`
        : `🎙️ تحليل الصوت — نموذج ${modelLabel}...`,
    });

    const whisperSentences = await transcribeLocalWhisperJSON(audioInputPath, whisperModel);
    if (whisperSentences.length === 0) throw new Error("لم يُكتشف كلام في هذا المقطع");

    // اللغة المكتشفة (نأخذها من أول جملة)
    const detectedLang = whisperSentences[0]?.lang ?? "unknown";
    logger.info({ jobId, sentenceCount: whisperSentences.length, detectedLang }, "Whisper done");

    const transcript = whisperSentences.map(s => s.text).join(" ");

    // ── الخطوة 3: تهيئة الجمل ───────────────────────────────────────────────
    const pendingSentences: StoredSentence[] = whisperSentences.map(ws => ({
      videoStart:       ws.start,
      videoEnd:         ws.end,
      arabicText:       "",
      audioStart:       0,
      audioEnd:         0,
      audioUrl:         undefined,
      audioDuration:    undefined,
      sentenceStatus:   "pending" as const,
      originalDuration: Math.max(0.5, ws.end - ws.start),
      ttsDuration:      undefined,
      speedRatio:       undefined,
    }));

    const total = whisperSentences.length;

    updateJob(jobId, {
      transcript,
      sentences: pendingSentences,
      progress: `🔄 معالجة ${total} جملة — ${engineLabel} — لغة: ${detectedLang}`,
    });

    // ── الخطوة 4: المعالجة المتوازية مع السياق ──────────────────────────────
    //
    // كل جملة تحصل على سياق من الجملتين السابقتين (إن وُجدتا).
    // هذا يحسّن جودة الترجمة بشكل كبير لأن المُترجم يفهم
    // ما سبق ويختار الكلمة الصحيحة.
    //
    const completedCountRef = { value: 0 };

    // بناء السياق: آخر جملتين نصيتين قبل الجملة الحالية
    function buildContext(idx: number): string | undefined {
      if (idx === 0) return undefined;
      const contextSentences = whisperSentences
        .slice(Math.max(0, idx - 2), idx)
        .map(s => s.text)
        .join(" ");
      return contextSentences || undefined;
    }

    // حد التزامن: 3 جمل كحد أقصى في نفس الوقت لتجنب Rate Limiting من Edge TTS
    const CONCURRENCY_LIMIT = 3;

    logger.info({ jobId, total, concurrency: CONCURRENCY_LIMIT }, "Processing sentences with concurrency limit");

    await runWithConcurrencyLimit(
      Array.from({ length: total }, (_, i) => i),
      CONCURRENCY_LIMIT,
      (i) => processSentence(
        jobId, whisperSentences[i], i, total, voice, translationEngine,
        tmpDir, perSentenceMap, completedCountRef,
        buildContext(i)
      )
    );

    if (perSentenceMap.size === 0) throw new Error("فشل معالجة جميع الجمل");

    const finalSentences = getJob(jobId)?.sentences ?? [];
    const totalAudioDuration = finalSentences.reduce((sum, s) => sum + (s.audioDuration ?? 0), 0);
    const failedCount = finalSentences.filter(s => s.sentenceStatus === "failed").length;

    updateJob(jobId, {
      status:           "completed",
      progress:         failedCount > 0
        ? `✅ ${perSentenceMap.size}/${total} جاهزة — ⚠️ ${failedCount} فشلت`
        : `✅ ${perSentenceMap.size}/${total} جملة جاهزة للتشغيل`,
      suggestedRate:    1.0,
      audioDurationSec: totalAudioDuration,
    });

    logger.info({ jobId, ready: perSentenceMap.size, total, failed: failedCount },
      "Processing complete");

  } catch (err: any) {
    const msg = err?.message || "خطأ غير معروف";
    logger.error({ jobId, err: msg }, "Processing failed");
    updateJob(jobId, { status: "failed", progress: `❌ ${msg}`, error: msg });
  } finally {
    try { if (existsSync(audioInputPath)) await unlink(audioInputPath); } catch {}
  }
}
