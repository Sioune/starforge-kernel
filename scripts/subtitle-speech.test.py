"""No real speech model, network, or production files are used by these tests."""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import time
import types
import unittest
import wave
from pathlib import Path
from unittest.mock import patch
import numpy as np

spec = importlib.util.spec_from_file_location("subtitle_speech", Path(__file__).with_name("subtitle-speech.py"))
speech = importlib.util.module_from_spec(spec)
spec.loader.exec_module(speech)


class SpeechActivityTests(unittest.TestCase):
    def test_cpu_heartbeat_keeps_the_actual_phase_and_progress(self):
        clock = {"cpu": 1.0, "wall": 10.0}
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            with speech.CpuActivity("识别首段语音", .05, interval=60,
                                    cpu_clock=lambda: clock["cpu"], wall_clock=lambda: clock["wall"]) as activity:
                clock.update(cpu=1.2, wall=40.0)
                self.assertTrue(activity.pulse_if_active())
                activity.report("识别实际开口时间", .32)
                clock.update(cpu=1.3, wall=50.0)
                self.assertTrue(activity.pulse_if_active())
        states = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([(row["phase"], row["progress"]) for row in states],
                         [("识别首段语音", .05), ("识别首段语音", .05), ("识别实际开口时间", .32), ("识别实际开口时间", .32)])
        self.assertEqual(states[1]["activity"], "cpu")
        self.assertEqual(states[1]["cpu_seconds"], .2)
        self.assertEqual(states[1]["phase_elapsed_seconds"], 30.0)

    def test_elapsed_wall_time_without_cpu_does_not_send_a_heartbeat(self):
        clock = {"wall": 0.0}
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            with speech.CpuActivity("加载本地语音模型", .05, interval=60,
                                    cpu_clock=lambda: 2.0, wall_clock=lambda: clock["wall"]) as activity:
                for step in range(10):
                    clock["wall"] = step * 120.0
                    self.assertFalse(activity.pulse_if_active())
        self.assertEqual(len(output.getvalue().splitlines()), 1)

    def test_stage_exit_stops_the_thread_even_when_the_stage_raises(self):
        for raises in (False, True):
            with self.subTest(raises=raises):
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    activity = speech.CpuActivity("测试阶段", .05, interval=.01, cpu_clock=lambda: 1.0)
                    try:
                        with activity:
                            self.assertTrue(activity.worker.is_alive())
                            if raises:
                                raise RuntimeError("fixture failure")
                    except RuntimeError:
                        self.assertTrue(raises)
                    self.assertFalse(activity.worker.is_alive())
                    self.assertTrue(activity.stop.is_set())
                    prior = output.getvalue()
                    time.sleep(.03)
                    self.assertFalse(activity.pulse_if_active())
                    self.assertEqual(output.getvalue(), prior)

    def test_main_reports_eager_and_lazy_stages_without_changing_transcription(self):
        events, calls = [], {}

        def report(phase, value, **activity):
            events.append({"phase": phase, "progress": value, **activity})

        class FakeModel:
            def __init__(self, path, **options):
                self.assert_phase("加载本地语音模型")
                calls["model"] = (path, options)

            @staticmethod
            def assert_phase(expected):
                if events[-1]["phase"] != expected:
                    raise AssertionError((events[-1]["phase"], expected))

            def transcribe(self, audio, **options):
                self.assert_phase("分片识别语音")
                calls["transcribe"] = (audio, options)

                def segments():
                    yield types.SimpleNamespace(end=4.0, words=[types.SimpleNamespace(word="繁", start=1.0, end=2.0, probability=.9)])

                return segments(), types.SimpleNamespace(duration=10.0)

        class FakeOpenCC:
            def __init__(self, mode):
                calls["opencc"] = mode

            def convert(self, word):
                return "简" if word == "繁" else word

        with tempfile.TemporaryDirectory(prefix="subtitle-speech-test-") as folder:
            prompt, output, audio = (Path(folder) / "prompt.txt", Path(folder) / "words.json",
                                     Path(folder) / "fixture-audio")
            prompt.write_text("fixture prompt", encoding="utf8")
            with wave.open(str(audio), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(16000)
                handle.writeframes(b"\x00\x00" * 16000)
            with patch.object(speech, "progress", report), patch.dict(sys.modules, {
                "faster_whisper": types.SimpleNamespace(WhisperModel=FakeModel),
                "opencc": types.SimpleNamespace(OpenCC=FakeOpenCC),
            }), patch.dict(speech.os.environ), contextlib.chdir(folder):
                speech.main(["--model", "fixture-model", "--audio", "fixture-audio", "--output", str(output), "--prompt", str(prompt)])
                self.assertEqual(speech.os.environ["HF_HUB_OFFLINE"], "1")
                self.assertEqual(speech.os.environ["OMP_NUM_THREADS"], "2")
            self.assertEqual(json.loads(output.read_text(encoding="utf8")), {"duration": 1.0, "words": [{"text": "简", "start": 1.0, "end": 2.0, "probability": .9}]})
        self.assertEqual(calls["model"], ("fixture-model", {"device": "cpu", "compute_type": "int8", "cpu_threads": 2, "num_workers": 1, "local_files_only": True}))
        audio, options = calls["transcribe"]
        self.assertEqual(len(audio), 16000)
        self.assertTrue(np.allclose(audio, 0.0))
        self.assertEqual(options, {"language": "zh", "word_timestamps": True, "vad_filter": True,
            "beam_size": 5, "initial_prompt": None, "condition_on_previous_text": False, "hallucination_silence_threshold": 1.0})
        self.assertEqual(calls["opencc"], "t2s")
        self.assertEqual([row["phase"] for row in events], ["加载语音处理组件", "加载本地语音模型", "本地语音模型已加载", "读取整片声音", "分片识别语音", "分片识别语音", "语音识别完成"])
        self.assertEqual([row["progress"] for row in events[:5]], [.05, .05, .06, .08, .1])
        self.assertEqual(events[5]["progress"], .95)
        self.assertEqual(events[-1]["progress"], 1)


if __name__ == "__main__":
    unittest.main()
