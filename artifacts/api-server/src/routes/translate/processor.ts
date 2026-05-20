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
const MIN_ATEMPO = 0.85;
const MAX_ATEMPO = 2.1;
const TTS_SPEED_THRESHOLD = 1.3;
const MAX_TTS_RATE = 1.8;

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
  whisperModel?: string;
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
  lang?: string;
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
// atempo
// ─────────────────────────────────────────────────────────────────────────────
async function applyAtempo(inputPath: string, rate: number, outputPath: string): Promise<void> {
  const clamped = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rate));
  let filterStr: string;
  if (clamped > 2.0) {
    const half = Math.sqrt(clamped);
    filterStr = `atempo=${half.toFixed(4)},atempo=${half.toFixed(4)}`;
  } else if (clamped < 0.5) {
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
// Transcript via YouTube Captions API (أسرع وأكثر موثوقية من yt-dlp + Whisper)
// ─────────────────────────────────────────────────────────────────────────────
const transcriptApiScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "transcript_api.py"
);

const python3Bin = join(workspaceRoot, ".pythonlibs", "bin", "python3");

async function transcribeViaYouTubeCaptions(
  videoUrl: string,
  startTime: number,
  duration = 60
): Promise<WhisperSentence[]> {
  const pyBin = existsSync(python3Bin) ? python3Bin : "python3";

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>(
    (resolve, reject) => {
      execFile(
        pyBin,
        [transcriptApiScriptPath, videoUrl, String(startTime), String(duration)],
        { timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = (err as any)?.code ?? 0;
          // exit code 2 = no captions found, 3 = not installed — both are expected failures
          if (err && code !== 2 && code !== 3) {
            reject(Object.assign(err, { stderr }));
          } else {
            resolve({ stdout, stderr });
          }
        }
      );
    }
  );

  if (stderr) logger.info({ stderr: stderr.slice(0, 300) }, "transcript_api log");

  const raw = stdout.trim();
  if (!raw) throw new Error("لا توجد ترجمة نصية (captions) للفيديو");

  const parsed = JSON.parse(raw);
  if (parsed?.error) throw new Error(`Captions: ${parsed.error}`);

  // تحويل إلى WhisperSentence format
  return (parsed as Array<{ start: number; end: number; text: string; lang?: string }>).map(s => ({
    start: s.start,
    end:   s.end,
    text:  s.text,
    lang:  s.lang ?? "en",
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Whisper (fallback عندما لا توجد captions)
// ─────────────────────────────────────────────────────────────────────────────
const whisperScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "whisper_local.py"
);

let localWhisperReady = false;

async function transcribeLocalWhisperJSON(
  audioPath: string,
  modelSize = "small",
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
// Prompt الاحترافية للترجمة الكاملة (يُرسَل النص كاملاً كفقرة واحدة)
// ─────────────────────────────────────────────────────────────────────────────
function buildStoryTranslationPrompt(inputText: string): { system: string; user: string } {
  const system = `أنت نظام ذكاء اصطناعي متخصص في الترجمة الاحترافية وإعادة صياغة النصوص وفهم السياق القصصي والحواري.`;

  const user = `المهمة:
قم بأخذ النص التالي كاملاً (كفقرة واحدة متصلة) واعتبره قصة أو مشهد كامل، وليس جمل منفصلة أو سطور ترجمة.

قبل الترجمة:
- اقرأ النص بالكامل أولاً.
- اجمع الجمل المتقطعة وافهمها كقصة واحدة.
- حلل تسلسل الأحداث والشخصيات والسياق العام.

ثم:
- أعد كتابة النص بشكل احترافي وسلس.
- ترجم المعنى بدقة مع الحفاظ على السياق الكامل.
- أعد بناء الجمل إذا كانت مكسورة أو غير مفهومة.
- اجعل النص طبيعيًا مثل رواية أو قصة مكتوبة بشكل احترافي، وليس ترجمة يوتيوب أو Subtitles.
- تجنب الترجمة الحرفية قدر الإمكان.

إذا كان النص غير واضح أو يحتوي على كلمات ناقصة أو أخطاء:
- استنتج المعنى من السياق الكامل للقصة.
- أعد صياغته بشكل منطقي دون اختراع أحداث جديدة.

إذا كان النص عبارة عن قصة أو مانهوا أو مانجا أو حوار:
- اجعل الأسلوب عربيًا طبيعيًا وسلسًا.
- حافظ على ترتيب الأحداث والشخصيات.
- اجعل القراءة ممتعة وواضحة.

قواعد مهمة:
- لا تتعامل مع النص كسطور منفصلة.
- لا تترجم كل جملة لوحدها.
- لا تشرح.
- لا تضف ملاحظات.
- لا تعرض النص الأصلي.
- لا تضع عناوين.
- أخرج النص النهائي فقط.
- اجعل النتيجة جاهزة للنشر أو الدبلجة مباشرة.

النص:
"""
${inputText}
"""

الإخراج:
النص المحسن فقط.`;

  return { system, user };
}

// ─────────────────────────────────────────────────────────────────────────────
// Pollinations — يُرسل طلب واحد لـ openai مع retry سريع
// ملاحظة: الموديلات الأخرى (claude, mistral, llama) تُرجع 404 — openai فقط يعمل
// ─────────────────────────────────────────────────────────────────────────────
async function pollinationsRequest(
  messages: Array<{ role: string; content: string }>,
  timeoutMs = 30_000,
  temperature = 0.3
): Promise<string> {
  const tryOnce = async (attemptTimeoutMs: number): Promise<string> => {
    const resp = await fetch("https://text.pollinations.ai/openai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0" },
      body: JSON.stringify({ model: "openai", messages, temperature, seed: Math.floor(Math.random() * 9999) }),
      signal: AbortSignal.timeout(attemptTimeoutMs),
    });
    if (!resp.ok) throw new Error(`Pollinations HTTP ${resp.status}`);
    const data = await resp.json() as any;
    const text = (data?.choices?.[0]?.message?.content ?? "").trim();
    if (!text) throw new Error("Pollinations: empty response");
    return text;
  };

  // المحاولة الأولى
  try {
    return await tryOnce(Math.min(25_000, timeoutMs));
  } catch (e1: any) {
    logger.warn({ err: e1?.message }, "Pollinations attempt 1 failed, retrying...");
  }

  // انتظر ثانيتين ثم حاول مرة أخيرة
  await new Promise(r => setTimeout(r, 2_000));
  return await tryOnce(Math.min(25_000, timeoutMs));
}

// ─────────────────────────────────────────────────────────────────────────────
// المرحلة 1+2+3+4: الترجمة الاحترافية للقصة كاملة (فقرة واحدة)
// ─────────────────────────────────────────────────────────────────────────────
async function translateFullStory(
  fullText: string,
  engine: TranslationEngine,
  jobId: string
): Promise<string> {
  logger.info({ jobId, engine, chars: fullText.length }, "Phase 1-4: full story translation");

  const { system, user } = buildStoryTranslationPrompt(fullText);
  const messages = [
    { role: "system", content: system },
    { role: "user",   content: user   },
  ];

  // ── OpenAI (مباشر) ──────────────────────────────────────────────────────
  if (engine === "openai" && isOpenAIConfigured()) {
    try {
      const resp = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: messages as any,
        max_completion_tokens: 2048,
        temperature: 0.3,
      });
      const result = resp.choices[0]?.message?.content?.trim() ?? "";
      if (result) return result;
    } catch (err) {
      logger.warn({ jobId, err }, "OpenAI full story failed, trying Pollinations");
    }
  }

  // ── Pollinations ─────────────────────────────────────────────────────────
  if (engine === "pollinations" || engine === "openai") {
    try {
      const result = await pollinationsRequest(messages, 55_000, 0.3);
      if (result) return result;
    } catch (err) {
      logger.warn({ jobId, err }, "Pollinations full story failed, falling back to Google");
    }
  }

  // ── Google Translate — ترجم الفقرة كاملة (حد 5000 حرف) ──────────────────
  const chunk = fullText.slice(0, 4800);
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=${encodeURIComponent(chunk)}`;
  try {
    const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (response.ok) {
      const data = await response.json() as any[][];
      let result = "";
      if (Array.isArray(data?.[0])) {
        for (const part of data[0]) {
          if (Array.isArray(part) && part[0]) result += part[0];
        }
      }
      if (result.trim()) return result.trim();
    }
  } catch {}

  throw new Error("فشلت جميع محركات الترجمة");
}

// ─────────────────────────────────────────────────────────────────────────────
// المرحلة 5: إعادة تقسيم النص العربي إلى N جمل تطابق توقيتات Whisper
// ─────────────────────────────────────────────────────────────────────────────
async function resegmentArabicText(
  arabicStory: string,
  originalSentences: WhisperSentence[],
  engine: TranslationEngine,
  jobId: string
): Promise<string[]> {
  const count = originalSentences.length;
  if (count === 1) return [arabicStory];

  logger.info({ jobId, count }, "Phase 5: re-segmenting Arabic text into sentences");

  const systemPrompt = `You are a text segmentation expert. Split an Arabic story into exactly ${count} segments matching the original English sentences. Return ONLY a JSON array.`;

  const userPrompt = `I have ${count} English sentences and their complete Arabic translation as a story.
Split the Arabic story into exactly ${count} segments — one per English sentence.

Original English sentences:
${originalSentences.map((s, i) => `${i + 1}. "${s.text.trim()}"`).join("\n")}

Complete Arabic translation:
"${arabicStory}"

Rules:
- Return ONLY a valid JSON array with exactly ${count} strings
- Each Arabic segment must match the corresponding English sentence meaning
- Keep the Arabic natural and complete
- No explanations, no extra text

JSON array:`;

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user",   content: userPrompt  },
  ];

  const parseJsonArray = (text: string, expected: number): string[] | null => {
    try {
      const match = text.match(/\[[\s\S]*\]/);
      if (!match) return null;
      const arr = JSON.parse(match[0]) as unknown[];
      if (!Array.isArray(arr) || arr.length !== expected) return null;
      return arr.map(x => String(x).trim()).filter(Boolean);
    } catch { return null; }
  };

  // نجرب Pollinations أو OpenAI
  if (engine === "openai" && isOpenAIConfigured()) {
    try {
      const resp = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: messages as any,
        max_completion_tokens: 2048,
        temperature: 0.1,
      });
      const text = resp.choices[0]?.message?.content?.trim() ?? "";
      const arr = parseJsonArray(text, count);
      if (arr) return arr;
    } catch (err) {
      logger.warn({ jobId, err }, "OpenAI resegment failed");
    }
  } else {
    try {
      const text = await pollinationsRequest(messages, 45_000, 0.1);
      const arr = parseJsonArray(text, count);
      if (arr) {
        logger.info({ jobId, count }, "Resegmentation success via Pollinations");
        return arr;
      }
      logger.warn({ jobId, got: text.slice(0, 200) }, "Resegment: invalid JSON, using fallback");
    } catch (err) {
      logger.warn({ jobId, err }, "Pollinations resegment failed");
    }
  }

  // Fallback: تقسيم نسبي حسب مدة كل جملة الأصلية
  logger.info({ jobId }, "Using proportional fallback split");
  return proportionalSplit(arabicStory, originalSentences);
}

function proportionalSplit(text: string, sentences: WhisperSentence[]): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const totalDur = sentences.reduce((sum, s) => sum + Math.max(0.1, s.end - s.start), 0);
  const result: string[] = [];
  let wordIdx = 0;

  for (let i = 0; i < sentences.length; i++) {
    const isLast = i === sentences.length - 1;
    if (isLast) {
      result.push(words.slice(wordIdx).join(" ") || "...");
    } else {
      const ratio = Math.max(0.1, sentences[i].end - sentences[i].start) / totalDur;
      const wc = Math.max(1, Math.round(ratio * words.length));
      result.push(words.slice(wordIdx, wordIdx + wc).join(" ") || "...");
      wordIdx = Math.min(wordIdx + wc, words.length - (sentences.length - i - 1));
    }
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Google Translate — للاستخدام كـ fallback لجملة واحدة
// ─────────────────────────────────────────────────────────────────────────────
async function translateSentenceGoogle(text: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=${encodeURIComponent(text)}`;
  const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error(`Google Translate: ${response.status}`);
  const data = await response.json() as any[][];
  let result = "";
  if (Array.isArray(data?.[0])) {
    for (const part of data[0]) {
      if (Array.isArray(part) && part[0]) result += part[0];
    }
  }
  return result.trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// دالة الترجمة الرئيسية (4 مراحل + إعادة تقسيم)
// ─────────────────────────────────────────────────────────────────────────────
export async function translateSentencesBulk(
  sentences: WhisperSentence[],
  engine: TranslationEngine,
  jobId: string,
  onProgress: (msg: string) => void
): Promise<string[]> {
  const count = sentences.length;
  const engineLabel = engine === "pollinations" ? "Pollinations AI" :
                      engine === "openai"       ? "OpenAI GPT"      : "Google Translate";

  // المرحلة 1: تجميع النص
  onProgress(`📖 المرحلة 1/4 — تجميع النص (${count} جملة)`);
  const fullText = sentences.map(s => s.text.trim()).join(" ");
  logger.info({ jobId, chars: fullText.length, sentences: count }, "Phase 1: text collected");

  // المرحلة 2+3+4: فهم القصة + إعادة بناء الأحداث + الترجمة الاحترافية
  onProgress(`🧠 المرحلة 2/4 — ${engineLabel} يفهم القصة كاملة...`);
  const arabicStory = await translateFullStory(fullText, engine, jobId);
  logger.info({ jobId, chars: arabicStory.length }, "Phase 2-4: story translated");

  // المرحلة 5: إعادة التقسيم
  onProgress(`✂️ المرحلة 3/4 — إعادة بناء الجمل العربية (${count} جملة)...`);
  const arabicSentences = await resegmentArabicText(arabicStory, sentences, engine, jobId);
  logger.info({ jobId, segmented: arabicSentences.length }, "Phase 3: resegmented");

  onProgress(`🔊 المرحلة 4/4 — توليد الصوت العربي...`);

  return arabicSentences;
}

// ── دالة اختبار مكشوفة للـ API ──
export async function testTranslate(text: string, engine: string): Promise<string> {
  const sentences: WhisperSentence[] = [{ start: 0, end: 5, text }];
  const results = await translateSentencesBulk(
    sentences,
    (engine as TranslationEngine) || "pollinations",
    "test",
    () => {}
  );
  return results[0] ?? text;
}

// ─────────────────────────────────────────────────────────────────────────────
// حد التزامن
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
// معالجة جملة واحدة (TTS فقط — الترجمة تمت مسبقاً)
// ─────────────────────────────────────────────────────────────────────────────
async function processSentenceTTS(
  jobId: string,
  ws: WhisperSentence,
  arabicText: string,
  i: number,
  totalCount: number,
  voice: string,
  tmpDir: string,
  perSentenceMap: Map<number, string>,
  completedCountRef: { value: number }
): Promise<void> {
  try {
    const j1 = getJob(jobId);
    if (j1?.sentences) {
      j1.sentences[i] = { ...j1.sentences[i], arabicText, sentenceStatus: "tts" };
      updateJob(jobId, { sentences: [...j1.sentences] });
    }

    const ttsRaw   = join(tmpDir, `${jobId}-s${i}-raw.mp3`);
    const ttsFinal = join(tmpDir, `${jobId}-s${i}-final.mp3`);

    const ttsText = prepareTextForTTS(arabicText);
    const originalDuration = Math.max(0.5, ws.end - ws.start);

    // TTS بسرعة 1.0 أولاً لقياس المدة
    let ttsOk = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await synthesizeEdgeTTS(ttsText, voice, 1.0, ttsRaw);
        if (existsSync(ttsRaw)) { ttsOk = true; break; }
      } catch (ttsErr: any) {
        logger.warn({ jobId, i, attempt, err: ttsErr?.message }, "TTS attempt failed");
        if (attempt < 4) {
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
    logger.info({ jobId, i, originalDuration, ttsDurationNatural, rawRatio }, "Smart speed");

    let usedPath = ttsRaw;
    let finalTtsRate = 1.0;
    let finalAtempoRate = 1.0;

    if (rawRatio > TTS_SPEED_THRESHOLD) {
      if (rawRatio <= MAX_TTS_RATE) {
        finalTtsRate = Math.min(MAX_TTS_RATE, rawRatio);
        finalAtempoRate = 1.0;

        try { await unlink(ttsRaw); } catch {}
        let rettsOk = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await synthesizeEdgeTTS(ttsText, voice, finalTtsRate, ttsRaw);
            if (existsSync(ttsRaw)) { rettsOk = true; break; }
          } catch {
            if (attempt < 4) {
              await new Promise(r => setTimeout(r, 1500 * Math.pow(2, attempt) + Math.random() * 800));
            }
          }
        }
        if (!rettsOk) throw new Error("فشل توليد الصوت بالسرعة المطلوبة");
        usedPath = ttsRaw;

      } else {
        finalTtsRate = MAX_TTS_RATE;
        finalAtempoRate = Math.min(MAX_ATEMPO, rawRatio / MAX_TTS_RATE);

        try { await unlink(ttsRaw); } catch {}
        let rettsOk = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await synthesizeEdgeTTS(ttsText, voice, finalTtsRate, ttsRaw);
            if (existsSync(ttsRaw)) { rettsOk = true; break; }
          } catch {
            if (attempt < 4) {
              await new Promise(r => setTimeout(r, 1500 * Math.pow(2, attempt) + Math.random() * 800));
            }
          }
        }
        if (!rettsOk) throw new Error("فشل توليد الصوت بالسرعة المطلوبة");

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
          usedPath = ttsRaw;
        }
      }
    }

    const finalDuration = await getAudioDuration(usedPath);

    perSentenceMap.set(i, usedPath);
    completedCountRef.value++;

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
        progress:  `🔊 المرحلة 4/4 — توليد الصوت ${completedCountRef.value}/${totalCount}`,
      });
    }

  } catch (err: any) {
    logger.warn({ jobId, i, err: err?.message }, "Sentence TTS failed");
    const j = getJob(jobId);
    if (j?.sentences) {
      j.sentences[i] = { ...j.sentences[i], sentenceStatus: "failed" };
      updateJob(jobId, { sentences: [...j.sentences] });
    }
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
// المعالج الرئيسي
// ─────────────────────────────────────────────────────────────────────────────
export async function processVideoSegment(options: ProcessOptions): Promise<void> {
  const {
    jobId,
    videoUrl,
    startTime,
    voice,
    translationEngine = "pollinations",
    whisperModel = "small",
  } = options;

  const tmpDir = await mkdtemp(join(tmpdir(), "vt-"));
  const audioInputPath = join(tmpDir, `${jobId}-input.mp3`);

  const perSentenceMap = new Map<number, string>();
  sentenceAudioMap.set(jobId, perSentenceMap);

  try {
    const cookiesAvailable = await hasCookies();
    const cookiesArgs = cookiesAvailable ? ["--cookies", getCookiesPath()] : [];
    const safeUrl = cleanYouTubeUrl(videoUrl);

    logger.info({ jobId, startTime, translationEngine, whisperModel }, "Starting processing");

    // ── الخطوة 1: جلب النص — captions أولاً ثم Whisper fallback ─────────────
    let whisperSentences: WhisperSentence[] = [];
    let transcriptSource = "unknown";

    updateJob(jobId, { status: "processing", progress: "📋 جلب الترجمة النصية من YouTube..." });

    try {
      whisperSentences = await transcribeViaYouTubeCaptions(safeUrl, startTime, SEGMENT_DURATION);
      transcriptSource = "captions";
      logger.info({ jobId, count: whisperSentences.length }, "Captions fetched successfully");
    } catch (captionErr: any) {
      logger.warn({ jobId, err: captionErr?.message }, "Captions unavailable, falling back to Whisper");

      // Fallback: تنزيل الصوت + Whisper
      updateJob(jobId, { progress: "⬇️ لا توجد captions — تنزيل الصوت لـ Whisper..." });
      await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
      if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

      const firstRun = !localWhisperReady;
      const modelLabel = whisperModel === "small" ? "small (دقيق)" :
                         whisperModel === "medium" ? "medium (أدق)" :
                         whisperModel === "tiny"   ? "tiny (سريع)" : whisperModel;

      updateJob(jobId, {
        progress: firstRun
          ? `🎙️ تحميل نموذج Whisper ${modelLabel} (مرة واحدة فقط)...`
          : `🎙️ تحليل الصوت — نموذج ${modelLabel}...`,
      });

      whisperSentences = await transcribeLocalWhisperJSON(audioInputPath, whisperModel);
      transcriptSource = "whisper";
    }

    if (whisperSentences.length === 0) throw new Error("لم يُكتشف كلام في هذا المقطع");

    const detectedLang = whisperSentences[0]?.lang ?? "en";
    logger.info({ jobId, sentenceCount: whisperSentences.length, detectedLang, source: transcriptSource }, "Transcript ready");

    const transcript = whisperSentences.map(s => s.text).join(" ");
    const total = whisperSentences.length;

    // ── الخطوة 3: تهيئة الجمل بحالة pending ─────────────────────────────────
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

    updateJob(jobId, {
      transcript,
      sentences: pendingSentences,
      progress: `📖 المرحلة 1/4 — تجميع النص (${total} جملة)`,
    });

    // ── الخطوة 4: الترجمة الاحترافية بالأربع مراحل ───────────────────────────
    let arabicSentences: string[];
    try {
      arabicSentences = await translateSentencesBulk(
        whisperSentences,
        translationEngine,
        jobId,
        (msg) => updateJob(jobId, { progress: msg })
      );
    } catch (translationErr: any) {
      logger.warn({ jobId, err: translationErr?.message }, "Bulk translation failed, falling back to Google per-sentence");
      // Fallback: ترجمة جملة جملة بـ Google
      arabicSentences = await Promise.all(
        whisperSentences.map(ws => translateSentenceGoogle(ws.text).catch(() => ws.text))
      );
    }

    // تحديث حالة الجمل مع النص العربي (قبل TTS)
    const withArabicSentences: StoredSentence[] = whisperSentences.map((ws, i) => ({
      videoStart:       ws.start,
      videoEnd:         ws.end,
      arabicText:       arabicSentences[i] ?? "",
      audioStart:       0,
      audioEnd:         0,
      audioUrl:         undefined,
      audioDuration:    undefined,
      sentenceStatus:   "tts" as const,
      originalDuration: Math.max(0.5, ws.end - ws.start),
      ttsDuration:      undefined,
      speedRatio:       undefined,
    }));

    updateJob(jobId, {
      sentences: withArabicSentences,
      progress:  `🔊 المرحلة 4/4 — توليد الصوت العربي (${total} جملة)...`,
    });

    // ── الخطوة 5: TTS بالتوازي ───────────────────────────────────────────────
    const completedCountRef = { value: 0 };
    const CONCURRENCY_LIMIT = 3;

    await runWithConcurrencyLimit(
      Array.from({ length: total }, (_, i) => i),
      CONCURRENCY_LIMIT,
      (i) => processSentenceTTS(
        jobId,
        whisperSentences[i],
        arabicSentences[i] ?? whisperSentences[i].text,
        i,
        total,
        voice,
        tmpDir,
        perSentenceMap,
        completedCountRef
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

    logger.info({ jobId, ready: perSentenceMap.size, total, failed: failedCount }, "Processing complete");

  } catch (err: any) {
    const msg = err?.message || "خطأ غير معروف";
    logger.error({ jobId, err: msg }, "Processing failed");
    updateJob(jobId, { status: "failed", progress: `❌ ${msg}`, error: msg });
  } finally {
    try { if (existsSync(audioInputPath)) await unlink(audioInputPath); } catch {}
  }
}
