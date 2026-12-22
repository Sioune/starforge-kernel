"""Offline, bounded CPU transcription with chunked windows.

Long episodes make whole-file Whisper runs unreliable (VAD drops most of the
track and only the tail gets transcribed). We decode the WAV once, cut it into
overlapping windows, transcribe each window, then merge the words back on the
absolute timeline and drop duplicates that fall inside the overlap.

Stdout stays newline-delimited progress JSON.
"""
import argparse
import json
import os
import threading
import time
import wave
from pathlib import Path

CHUNK_SECONDS = 25.0
OVERLAP_SECONDS = 2.0


def progress(phase, value, **activity):
    print(json.dumps({"phase": phase, "progress": value, **activity}, ensure_ascii=False), flush=True)


class CpuActivity:
    """Report measured process CPU work without inventing transcription progress."""

    def __init__(self, phase, value, *, interval=10, minimum_cpu=.05,
                 cpu_clock=time.process_time, wall_clock=time.monotonic):
        self.phase, self.value = phase, value
        self.interval, self.minimum_cpu = interval, minimum_cpu
        self.cpu_clock, self.wall_clock = cpu_clock, wall_clock
        self.cpu_at_report, self.phase_started = cpu_clock(), wall_clock()
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.worker = threading.Thread(target=self._watch, daemon=True)

    def __enter__(self):
        self.report(self.phase, self.value)
        self.worker.start()
        return self

    def __exit__(self, *_error):
        self.stop.set()
        self.worker.join()

    def report(self, phase, value):
        with self.lock:
            self.phase, self.value = phase, value
            self.cpu_at_report, self.phase_started = self.cpu_clock(), self.wall_clock()
            progress(phase, value)

    def pulse_if_active(self):
        with self.lock:
            cpu_now, wall_now = self.cpu_clock(), self.wall_clock()
            cpu_delta = cpu_now - self.cpu_at_report
            if self.stop.is_set() or cpu_delta < self.minimum_cpu:
                return False
            progress(self.phase, self.value, activity="cpu", cpu_seconds=round(cpu_delta, 3),
                     phase_elapsed_seconds=round(max(0, wall_now - self.phase_started), 1))
            self.cpu_at_report = cpu_now
            return True

    def _watch(self):
        while not self.stop.wait(self.interval):
            self.pulse_if_active()


def read_wav(path):
    """Return (samples as float32 numpy array in [-1, 1], sample_rate)."""
    import numpy as np
    with wave.open(path, "rb") as handle:
        channels, width, rate = handle.getnchannels(), handle.getsampwidth(), handle.getframerate()
        frames = handle.readframes(handle.getnframes())
    if width != 2:
        raise RuntimeError(f"仅支持 16-bit PCM 音轨，实际位宽 {width * 8} bit")
    samples = np.frombuffer(frames, dtype=np.int16).astype("float32") / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples, rate


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--audio", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--prompt", required=True)
    # Optional second-pass bias for a single unresolved cue. Never set for the
    # whole-episode pass: long prompts make Whisper echo sentences.
    parser.add_argument("--initial-prompt", default="")
    # Short shouts and soft final lines can be removed by VAD. Targeted second
    # passes may disable it and retry when the VAD-filtered pass finds nothing.
    parser.add_argument("--no-vad", action="store_true")
    args = parser.parse_args(argv)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["OMP_NUM_THREADS"] = "2"
    with CpuActivity("加载语音处理组件", .05):
        from faster_whisper import WhisperModel
        from opencc import OpenCC
        to_simplified = OpenCC("t2s")

    with CpuActivity("加载本地语音模型", .05):
        model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=2, num_workers=1,
                             local_files_only=True)
    progress("本地语音模型已加载", .06)
    prompt = Path(args.prompt).read_text(encoding="utf-8")[:1800]

    with CpuActivity("读取整片声音", .08):
        samples, rate = read_wav(args.audio)
    duration = len(samples) / float(rate)
    chunk = int(CHUNK_SECONDS * rate)
    overlap = int(OVERLAP_SECONDS * rate)
    starts = list(range(0, max(1, len(samples)), max(1, chunk - overlap)))
    words = []
    with CpuActivity("分片识别语音", .1) as activity:
        for index, start in enumerate(starts):
            piece = samples[start:start + chunk]
            if len(piece) < rate * 0.2:
                continue
            # Do not seed Whisper with the full subtitle text as initial_prompt.
            # On quiet/BGM-heavy stretches it echoes cue sentences and emits
            # repeated or multilingual hallucinations, which destroys the word
            # timestamps we need for alignment. Bias-free recognition still gets
            # homophones and common ASR slips, which the fuzzy cue matcher
            # handles; those are much cheaper than fabricated sentences.
            segments, _info = model.transcribe(piece, language="zh", word_timestamps=True,
                                               vad_filter=not args.no_vad,
                                               beam_size=5, condition_on_previous_text=False,
                                               hallucination_silence_threshold=1.0,
                                               initial_prompt=args.initial_prompt or None)
            offset = start / float(rate)
            # 后一片与前一片重叠：跳过落在重叠区里的重复词。
            keep_from = offset + (OVERLAP_SECONDS * 0.6 if index else 0.0)
            for segment in segments:
                for word in segment.words or []:
                    begin = offset + float(word.start)
                    end = offset + float(word.end)
                    if begin < keep_from:
                        continue
                    words.append({"text": to_simplified.convert(word.word), "start": begin, "end": end,
                                  "probability": float(word.probability)})
            activity.report("分片识别语音", min(.95, .1 + .85 * (start + len(piece)) / max(1, len(samples))))

    words.sort(key=lambda item: item["start"])
    Path(args.output).write_text(json.dumps({"duration": duration, "words": words}, ensure_ascii=False), encoding="utf-8")
    progress("语音识别完成", 1)


if __name__ == "__main__":
    main()
