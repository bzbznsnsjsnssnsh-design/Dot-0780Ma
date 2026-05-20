#!/usr/bin/env python3
"""
Fetch YouTube captions using youtube_transcript_api.
Groups caption snippets into natural sentences of ~4-6 seconds each.
Output: JSON array of {start, end, text, lang}
"""
import sys
import json
import re

def extract_video_id(url_or_id: str) -> str:
    """Extract YouTube video ID from URL or return as-is if already an ID."""
    patterns = [
        r'(?:youtube\.com/watch\?v=|youtu\.be/)([A-Za-z0-9_-]{11})',
        r'^([A-Za-z0-9_-]{11})$',
    ]
    for pattern in patterns:
        m = re.search(pattern, url_or_id)
        if m:
            return m.group(1)
    return url_or_id  # best-effort

def group_into_sentences(snippets, start_sec: float, end_sec: float, target_duration: float = 5.0):
    """
    Group caption snippets into sentences.
    - start_sec / end_sec: only include snippets in this time window
    - target_duration: target sentence length in seconds
    """
    # Filter to time window
    filtered = [
        s for s in snippets
        if s['start'] >= start_sec and (end_sec <= 0 or s['start'] < end_sec)
    ]

    if not filtered:
        return []

    sentences = []
    current_text = []
    current_start = None
    current_end = None

    for snip in filtered:
        s_start = snip['start']
        s_end   = s_start + snip['duration']
        text    = snip['text'].strip()

        if not text or text == '[Music]' or text == '[Applause]':
            continue

        if current_start is None:
            current_start = s_start
            current_end   = s_end
            current_text  = [text]
        else:
            current_text.append(text)
            current_end = max(current_end, s_end)

        # Check if we should end this sentence:
        # 1. Duration reached target
        # 2. Or text ends with sentence-ending punctuation
        duration = current_end - current_start
        joined = ' '.join(current_text)
        ends_sentence = bool(re.search(r'[.!?]$', text))

        if duration >= target_duration or (duration >= 2.0 and ends_sentence):
            sentences.append({
                'start': round(current_start, 3),
                'end':   round(current_end, 3),
                'text':  joined,
                'lang':  'en',
            })
            current_text  = []
            current_start = None
            current_end   = None

    # Flush remaining
    if current_text and current_start is not None:
        sentences.append({
            'start': round(current_start, 3),
            'end':   round(current_end, 3),
            'text':  ' '.join(current_text),
            'lang':  'en',
        })

    return sentences


def main():
    if len(sys.argv) < 2:
        print(json.dumps({'error': 'Usage: transcript_api.py <video_url_or_id> [start_sec] [duration_sec]'}))
        sys.exit(1)

    video_ref  = sys.argv[1]
    start_sec  = float(sys.argv[2]) if len(sys.argv) > 2 else 0.0
    duration   = float(sys.argv[3]) if len(sys.argv) > 3 else 60.0
    end_sec    = start_sec + duration if duration > 0 else -1.0

    video_id = extract_video_id(video_ref)

    try:
        from youtube_transcript_api import YouTubeTranscriptApi
        api = YouTubeTranscriptApi()

        # Try to get English transcript first, then any available
        transcript_data = None
        errors = []

        for lang in ['en', 'en-US', 'en-GB', 'en-CA']:
            try:
                transcript_data = api.fetch(video_id, languages=[lang])
                break
            except Exception as e:
                errors.append(f'{lang}: {e}')

        if transcript_data is None:
            # Try auto-generated with any language
            try:
                transcript_data = api.fetch(video_id)
            except Exception as e:
                errors.append(f'auto: {e}')

        if transcript_data is None:
            print(json.dumps({'error': f'No transcript found. Errors: {"; ".join(errors)}'}))
            sys.exit(2)

        # Convert to dict list
        snippets = [{'text': s.text, 'start': s.start, 'duration': s.duration} for s in transcript_data]

        # Group into sentences
        sentences = group_into_sentences(snippets, start_sec, end_sec)

        if not sentences:
            print(json.dumps({'error': f'No captions in range {start_sec}-{end_sec}s'}))
            sys.exit(2)

        print(json.dumps(sentences))

    except ImportError:
        print(json.dumps({'error': 'youtube_transcript_api not installed'}))
        sys.exit(3)
    except Exception as e:
        print(json.dumps({'error': str(e)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
