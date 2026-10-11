"""Offline, bounded CPU transcription. Stdout is newline-delimited progress JSON."""
import argparse
import json
import os
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--model", required=True)
parser.add_argument("--audio", required=True)
parser.add_argument("--output", required=True)
parser.add_argument("--prompt", required=True)
args = parser.parse_args()
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["OMP_NUM_THREADS"] = "2"
from faster_whisper import WhisperModel
from opencc import OpenCC
to_simplified = OpenCC("t2s")

def progress(phase, value):
    print(json.dumps({"phase": phase, "progress": value}, ensure_ascii=False), flush=True)

progress("加载本地语音模型", .05)
model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=2, num_workers=1,
                     local_files_only=True)
prompt = Path(args.prompt).read_text(encoding="utf-8")[:1800]
segments, info = model.transcribe(args.audio, language="zh", word_timestamps=True, vad_filter=True,
                                 beam_size=5, initial_prompt=prompt, condition_on_previous_text=False,
                                 hallucination_silence_threshold=1.0)
words = []
for segment in segments:
    for word in segment.words or []:
        words.append({"text": to_simplified.convert(word.word), "start": word.start, "end": word.end, "probability": word.probability})
    progress("识别实际开口时间", min(.95, .1 + .85 * segment.end / max(1, info.duration)))
Path(args.output).write_text(json.dumps({"duration": info.duration, "words": words}, ensure_ascii=False), encoding="utf-8")
progress("语音识别完成", 1)
