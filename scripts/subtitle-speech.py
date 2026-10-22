"""Offline, bounded CPU transcription. Stdout is newline-delimited progress JSON."""
import argparse
import json
import os
import threading
import time
from pathlib import Path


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
            # Polling overhead is far below this threshold. A sleeping/deadlocked
            # process receives no artificial stdout heartbeat to defeat watchdogs.
            if self.stop.is_set() or cpu_delta < self.minimum_cpu:
                return False
            progress(self.phase, self.value, activity="cpu", cpu_seconds=round(cpu_delta, 3),
                     phase_elapsed_seconds=round(max(0, wall_now - self.phase_started), 1))
            self.cpu_at_report = cpu_now
            return True

    def _watch(self):
        while not self.stop.wait(self.interval):
            self.pulse_if_active()


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--audio", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--prompt", required=True)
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
    progress("本地语音模型已加载", .05)
    prompt = Path(args.prompt).read_text(encoding="utf-8")[:1800]
    # faster-whisper decodes audio, runs VAD and extracts features before this
    # call returns; encoding/generation is lazy until segments is iterated.
    with CpuActivity("读取声音并检测语音", .05):
        segments, info = model.transcribe(args.audio, language="zh", word_timestamps=True, vad_filter=True,
                                         beam_size=5, initial_prompt=prompt, condition_on_previous_text=False,
                                         hallucination_silence_threshold=1.0)
    words = []
    with CpuActivity("识别首段语音", .05) as activity:
        for segment in segments:
            for word in segment.words or []:
                words.append({"text": to_simplified.convert(word.word), "start": word.start, "end": word.end, "probability": word.probability})
            activity.report("识别实际开口时间", min(.95, .1 + .85 * segment.end / max(1, info.duration)))
    Path(args.output).write_text(json.dumps({"duration": info.duration, "words": words}, ensure_ascii=False), encoding="utf-8")
    progress("语音识别完成", 1)


if __name__ == "__main__":
    main()
