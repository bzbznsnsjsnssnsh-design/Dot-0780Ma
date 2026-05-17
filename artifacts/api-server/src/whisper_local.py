#!/usr/bin/env python3
"""
Advanced audio transcription pipeline:
  Audio Input -> VAD -> faster-whisper -> Post-processing -> Output

Usage:
  python3 whisper_local.py <audio_file> [model_size]          # plain text output
  python3 whisper_local.py <audio_file> [model_size] --json   # JSON [{start,end,text}]
  python3 whisper_local.py <audio_file> [model_size] --json --lang ar  # force language

Exit codes: 0=ok, 2=no speech
"""
import sys
import os
import re
import json
import warnings
warnings.filterwarnings("ignore")


FILLER_WORDS = {
    # English
    "uh", "um", "hmm", "hm", "ugh", "uhh", "umm", "ah", "ahh", "er", "err",
    # Arabic
    "آه", "أم", "إم", "هم", "أه",
    # French
    "euh",
    # Spanish
    "eh", "este",
    # German
    "äh", "ähm",
    # Japanese
    "えーと", "あの",
}


def post_process(text: str) -> str:
    words = text.split()
    cleaned = []
    for w in words:
        stripped = w.strip(".,!?;:-").lower()
        if stripped not in FILLER_WORDS:
            cleaned.append(w)
    result = " ".join(cleaned)
    result = re.sub(r"\[.*?\]", "", result)
    result = re.sub(r"\(.*?\)", "", result)
    result = re.sub(r"\s+", " ", result)
    return result.strip()


def merge_short_segments(segments: list, min_duration: float = 0.8) -> list:
    """
    دمج الجمل القصيرة جداً مع الجملة التالية لتجنب TTS مقطّع.
    أي جملة أقل من min_duration ثانية تُدمج مع التالية.
    """
    if not segments:
        return segments

    merged = []
    i = 0
    while i < len(segments):
        seg = segments[i]
        duration = seg["end"] - seg["start"]

        if duration < min_duration and i + 1 < len(segments):
            next_seg = segments[i + 1]
            combined = {
                "start": seg["start"],
                "end": next_seg["end"],
                "text": seg["text"].rstrip(".,!?") + " " + next_seg["text"],
                "words": (seg.get("words") or []) + (next_seg.get("words") or []),
            }
            merged.append(combined)
            i += 2
        else:
            merged.append(seg)
            i += 1

    return merged


def split_long_segments(segments: list, max_words: int = 30) -> list:
    """
    تقسيم الجمل الطويلة جداً (أكثر من max_words كلمة) إلى جملتين.
    هذا يمنع TTS من إنتاج ملف صوتي طويل جداً يصعب تسريعه.
    """
    result = []
    for seg in segments:
        words = seg.get("words") or []
        text_words = seg["text"].split()

        if len(text_words) <= max_words or len(words) < 4:
            result.append(seg)
            continue

        mid = len(words) // 2
        mid_time = (words[mid]["end"] + words[mid + 1]["start"]) / 2 if mid + 1 < len(words) else seg["end"]

        first_text = " ".join(w["word"] for w in words[:mid]).strip()
        second_text = " ".join(w["word"] for w in words[mid:]).strip()

        if first_text:
            result.append({
                "start": seg["start"],
                "end": mid_time,
                "text": first_text,
                "words": words[:mid],
            })
        if second_text:
            result.append({
                "start": mid_time,
                "end": seg["end"],
                "text": second_text,
                "words": words[mid:],
            })

    return result


def transcribe(audio_path: str, model_size: str = "small", return_json: bool = False,
               force_lang: str = None):
    from faster_whisper import WhisperModel

    file_size = os.path.getsize(audio_path)
    print(f"[pipeline] start model={model_size} size={file_size}B lang={force_lang or 'auto'}", file=sys.stderr)

    model = WhisperModel(
        model_size,
        device="cpu",
        compute_type="int8",
        download_root=os.path.expanduser("~/.cache/whisper"),
    )

    print("[pipeline] model loaded — VAD + transcribing...", file=sys.stderr)

    def run_transcription(use_vad: bool, threshold: float = 0.28):
        kwargs = dict(
            beam_size=5,
            best_of=5,
            language=force_lang,          # None = auto-detect, or forced like "ar","en","fr"...
            condition_on_previous_text=True,
            word_timestamps=True,
            vad_filter=use_vad,
        )
        if use_vad:
            kwargs["vad_parameters"] = {
                "min_silence_duration_ms": 400,   # ↓ من 500 لالتقاط الوقفات القصيرة
                "speech_pad_ms": 250,
                "threshold": threshold,
            }
        segs, inf = model.transcribe(audio_path, **kwargs)
        return list(segs), inf

    # المحاولة الأولى: VAD مع threshold افتراضي
    segments_list, info = run_transcription(use_vad=True, threshold=0.28)

    # Fallback 1: threshold أخفض إذا لم يُكتشف كلام كافٍ
    if len(segments_list) == 0:
        print("[pipeline] retry with threshold=0.15", file=sys.stderr)
        segments_list, info = run_transcription(use_vad=True, threshold=0.15)

    # Fallback 2: بدون VAD إطلاقاً
    if len(segments_list) == 0:
        print("[pipeline] retry without VAD", file=sys.stderr)
        segments_list, info = run_transcription(use_vad=False)

    detected_lang = info.language
    lang_prob = info.language_probability

    print(
        f"[pipeline] lang={detected_lang} prob={lang_prob:.2f}",
        file=sys.stderr,
    )

    # تحذير إذا كانت درجة الثقة بالغة ضعف (يعني صوت غير واضح)
    if lang_prob < 0.6:
        print(
            f"[pipeline] WARNING: low language confidence ({lang_prob:.2f}). "
            "Consider using a larger model (medium/large).",
            file=sys.stderr,
        )

    sentences = []
    all_texts = []
    total_words = 0

    for seg in segments_list:
        raw = seg.text.strip()
        if not raw:
            continue

        cleaned = post_process(raw)
        if not cleaned:
            continue

        word_count = len(seg.words) if seg.words else 0
        total_words += word_count
        print(
            f"[pipeline] [{seg.start:.1f}-{seg.end:.1f}] words={word_count} | {cleaned[:60]}",
            file=sys.stderr,
        )

        words_list = []
        if seg.words:
            for w in seg.words:
                words_list.append({
                    "word": w.word.strip(),
                    "start": round(w.start, 3),
                    "end": round(w.end, 3),
                })

        sentences.append({
            "start": round(seg.start, 3),
            "end": round(seg.end, 3),
            "text": cleaned,
            "words": words_list,
            "lang": detected_lang,          # ← نرسل اللغة المكتشفة للـ processor
        })
        all_texts.append(cleaned)

    print(
        f"[pipeline] done segs={len(sentences)} words={total_words}",
        file=sys.stderr,
    )

    if return_json:
        if not sentences:
            return []

        # تحسين هيكل الجمل: دمج القصيرة + تقسيم الطويلة
        sentences = merge_short_segments(sentences, min_duration=0.8)
        sentences = split_long_segments(sentences, max_words=30)
        print(f"[pipeline] after restructure: {len(sentences)} segments", file=sys.stderr)
        return sentences

    result = " ".join(all_texts)
    result = re.sub(r"\s+", " ", result).strip()
    return result


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: whisper_local.py <audio_file> [model_size] [--json] [--lang LANG]", file=sys.stderr)
        sys.exit(1)

    audio_file = sys.argv[1]
    model_size = "small"   # ← تغيير الافتراضي من tiny إلى small
    use_json = False
    force_lang = None

    args = sys.argv[2:]
    i = 0
    while i < len(args):
        if args[i] == "--json":
            use_json = True
        elif args[i] == "--lang" and i + 1 < len(args):
            force_lang = args[i + 1]
            i += 1
        elif not args[i].startswith("-"):
            model_size = args[i]
        i += 1

    if not os.path.exists(audio_file):
        print(f"File not found: {audio_file}", file=sys.stderr)
        sys.exit(1)

    result = transcribe(audio_file, model_size, return_json=use_json, force_lang=force_lang)

    if use_json:
        if result:
            print(json.dumps(result, ensure_ascii=False), end="")
        else:
            print("[]", end="")
            sys.exit(2)
    else:
        if result:
            print(result, end="")
        else:
            print("[no speech detected]", end="")
            sys.exit(2)
