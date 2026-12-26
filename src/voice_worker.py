# -*- coding: utf-8 -*-
"""
Ultra-lightweight offline Vietnamese Voice & Biometric Speaker ID Worker for EduAgent.
- STT Primary: sherpa-onnx Zipformer-30M-RNNT-6000h (int8, ~35MB, ~80ms on CPU, 0 VRAM).
- Speaker ID Primary: sherpa-onnx CAM++ 16kHz 192-D neural speaker verification (~21ms on CPU).
- Speaker ID Fallback: Pure-NumPy 64-D log-Mel + MFCC + Pitch acoustic voiceprint (~8ms on CPU).
"""
import json
import os
import sys
import time
import wave
import numpy as np

sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHERPA_DIR = os.environ.get("TEACHER_PET_MODEL_DIR") or os.path.join(
    BASE_DIR, ".models", "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
)
CHOTU_DIR = os.environ.get("TEACHER_PET_CHOTU_DIR") or os.path.join(
    BASE_DIR, ".models", "chotu-tts-v0.3"
)
SPEAKER_DIR = os.environ.get("TEACHER_PET_SPEAKER_DIR") or os.path.join(
    BASE_DIR, ".models", "speaker-id"
)

_sherpa_recognizer = None
_speaker_extractor = None
_speaker_extractor_checked = False
_whisper_model = None
_chotu_backend = None
_mel_fb_cache = {}
ALLOWED_EN_VOICES = ("af_heart", "am_michael", "bf_emma", "bm_lewis")

NEURAL_THRESHOLDS = {
    "relaxed": 0.38,
    "balanced": 0.45,
    "strict": 0.53,
}
ACOUSTIC_THRESHOLDS = {
    "relaxed": 0.78,
    "balanced": 0.84,
    "strict": 0.89,
}


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_sherpa():
    global _sherpa_recognizer
    if _sherpa_recognizer is not None:
        return _sherpa_recognizer

    encoder = os.path.join(SHERPA_DIR, "encoder.int8.onnx")
    decoder = os.path.join(SHERPA_DIR, "decoder.onnx")
    joiner = os.path.join(SHERPA_DIR, "joiner.int8.onnx")
    tokens = os.path.join(SHERPA_DIR, "tokens.txt")
    if not all(os.path.exists(p) for p in (encoder, decoder, joiner, tokens)):
        return None

    import sherpa_onnx

    t0 = time.perf_counter()
    _sherpa_recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=encoder,
        decoder=decoder,
        joiner=joiner,
        tokens=tokens,
        num_threads=2,
        provider="cpu",
        decoding_method="greedy_search",
    )
    emit({
        "event": "ready",
        "engine": "sherpa-zipformer-vi-30m",
        "load_ms": int((time.perf_counter() - t0) * 1000),
    })
    return _sherpa_recognizer


def load_speaker_extractor():
    global _speaker_extractor, _speaker_extractor_checked
    if _speaker_extractor_checked:
        return _speaker_extractor
    _speaker_extractor_checked = True

    if not os.path.isdir(SPEAKER_DIR):
        return None

    candidates = [
        os.path.join(SPEAKER_DIR, "campplus_sv_16k.onnx"),
    ]
    for fn in sorted(os.listdir(SPEAKER_DIR)):
        if fn.lower().endswith(".onnx"):
            full = os.path.join(SPEAKER_DIR, fn)
            if full not in candidates:
                candidates.append(full)

    model_path = next((p for p in candidates if os.path.exists(p)), None)
    if not model_path:
        return None

    try:
        import sherpa_onnx
        cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=model_path,
            num_threads=2,
            debug=False,
            provider="cpu",
        )
        _speaker_extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
        return _speaker_extractor
    except Exception as exc:
        sys.stderr.write(f"[SpeakerID] Failed loading ONNX extractor: {exc}\n")
        _speaker_extractor = None
        return None


def read_wav_raw_float32(wav_path: str):
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1 and samples.size >= nch:
        samples = samples.reshape(-1, nch).mean(axis=1)
    if samples.size == 0:
        return sr, samples, 0.0, 0.0
    # Remove DC offset
    samples = samples - float(np.mean(samples))
    peak = float(np.max(np.abs(samples)))
    rms = float(np.sqrt(np.mean(samples * samples)))
    return sr, samples, rms, peak


def analyze_voiced_speech(sr: int, samples: np.ndarray):
    """
    Separates near-field human voice frames from laptop speaker bleed, mechanical clicks, and fan hum.
    Returns (voiced_samples, voiced_duration_sec, speech_ratio, crest_factor).
    """
    if samples.size < int(sr * 0.15):
        return samples, 0.0, 0.0, 0.0

    rms_total = float(np.sqrt(np.mean(samples * samples))) + 1e-7
    peak_total = float(np.max(np.abs(samples)))
    crest = peak_total / rms_total

    frame_len = max(160, int(sr * 0.025))
    hop = max(80, int(sr * 0.0125))
    n_frames = max(1, 1 + (samples.size - frame_len) // hop)
    if samples.size < frame_len:
        return samples, float(samples.size) / sr, 1.0, crest

    energies = np.empty(n_frames, dtype=np.float32)
    zcrs = np.empty(n_frames, dtype=np.float32)
    band_ratios = np.empty(n_frames, dtype=np.float32)

    win = np.hanning(frame_len).astype(np.float32)
    freqs = np.fft.rfftfreq(frame_len, d=1.0 / sr)
    voice_mask = (freqs >= 95.0) & (freqs <= 3600.0)

    for idx in range(n_frames):
        st = idx * hop
        seg = samples[st:st + frame_len]
        energies[idx] = float(np.sqrt(np.mean(seg * seg)))
        signs = np.signbit(seg)
        zcrs[idx] = float(np.mean(signs[1:] != signs[:-1]))
        spec = np.abs(np.fft.rfft(seg * win)) ** 2
        tot_e = float(np.sum(spec)) + 1e-9
        band_ratios[idx] = float(np.sum(spec[voice_mask])) / tot_e

    noise_est = float(np.percentile(energies, 20))
    e_thresh = max(0.0042, noise_est * 2.15, float(np.max(energies)) * 0.14)

    voiced_mask = (
        (energies >= e_thresh)
        & (band_ratios >= 0.56)
        & (zcrs >= 0.012)
        & (zcrs <= 0.36)
    )

    voiced_count = int(np.sum(voiced_mask))
    voiced_sec = (voiced_count * hop) / float(sr)
    speech_ratio = voiced_count / float(max(1, n_frames))

    if voiced_count < 4:
        return np.array([], dtype=np.float32), voiced_sec, speech_ratio, crest

    # Collect contiguous voiced regions with 1-frame padding so formants stay intact
    keep = np.zeros(samples.size, dtype=bool)
    for idx, is_v in enumerate(voiced_mask):
        if is_v:
            a = max(0, (idx - 1) * hop)
            b = min(samples.size, (idx + 2) * hop + frame_len)
            keep[a:b] = True

    voiced_samples = samples[keep]
    return voiced_samples, voiced_sec, speech_ratio, crest


def _build_mel_filterbank(sr: int, n_fft: int = 512, n_mels: int = 24):
    key = (sr, n_fft, n_mels)
    if key in _mel_fb_cache:
        return _mel_fb_cache[key]

    def hz_to_mel(hz):
        return 2595.0 * np.log10(1.0 + hz / 700.0)

    def mel_to_hz(mel):
        return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)

    low_mel = hz_to_mel(80.0)
    high_mel = hz_to_mel(min(7600.0, sr * 0.48))
    mel_pts = np.linspace(low_mel, high_mel, n_mels + 2)
    hz_pts = mel_to_hz(mel_pts)
    bins = np.floor((n_fft + 1) * hz_pts / sr).astype(int)

    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        left, center, right = bins[m - 1], bins[m], bins[m + 1]
        if center <= left:
            center = left + 1
        if right <= center:
            right = center + 1
        for k in range(left, min(center, fb.shape[1])):
            fb[m - 1, k] = (k - left) / float(center - left)
        for k in range(center, min(right, fb.shape[1])):
            fb[m - 1, k] = (right - k) / float(right - center)

    _mel_fb_cache[key] = fb
    return fb


def compute_acoustic_voiceprint_64d(sr: int, voiced_samples: np.ndarray):
    """Pure-NumPy 64-D L2-normalized speaker timbre + pitch embedding (fallback if ONNX absent)."""
    n_fft = 512
    hop = max(128, int(sr * 0.010))
    frame_len = min(n_fft, max(256, int(sr * 0.025)))
    if voiced_samples.size < frame_len:
        voiced_samples = np.pad(voiced_samples, (0, frame_len - voiced_samples.size))

    # Pre-emphasis
    emph = np.append(voiced_samples[0], voiced_samples[1:] - 0.97 * voiced_samples[:-1])
    n_frames = max(1, 1 + (emph.size - frame_len) // hop)
    win = np.hamming(frame_len).astype(np.float32)
    fb = _build_mel_filterbank(sr, n_fft=n_fft, n_mels=24)

    log_mels = np.zeros((n_frames, 24), dtype=np.float32)
    pitches = []
    centroids = []
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)

    min_lag = max(1, int(sr / 360.0))
    max_lag = min(frame_len - 2, int(sr / 75.0))

    for i in range(n_frames):
        seg = emph[i * hop:i * hop + frame_len] * win
        spec = np.abs(np.fft.rfft(seg, n=n_fft)) ** 2
        mel_e = np.maximum(1e-8, fb @ spec)
        log_mels[i] = np.log(mel_e)
        centroids.append(float(np.sum(freqs * spec) / (np.sum(spec) + 1e-8)) / 4000.0)

        if max_lag > min_lag:
            ac = np.correlate(seg, seg, mode="full")[frame_len - 1:]
            ac0 = float(ac[0]) + 1e-8
            sub = ac[min_lag:max_lag]
            best_idx = int(np.argmax(sub))
            if sub[best_idx] / ac0 >= 0.28:
                f0 = sr / float(min_lag + best_idx)
                pitches.append(f0 / 350.0)

    # Cepstral mean normalization across utterance (removes mic volume difference, preserves vocal tract shape)
    cmn_mel = log_mels - np.mean(log_mels, axis=1, keepdims=True)
    mel_mean = np.mean(cmn_mel, axis=0)          # 24
    mel_std = np.std(cmn_mel, axis=0)            # 24

    # 12 DCT-II MFCC means
    n_m = 24
    k = np.arange(1, 13)[:, None]
    n_idx = np.arange(n_m)[None, :]
    dct_basis = np.cos(np.pi * k * (2 * n_idx + 1) / (2.0 * n_m)).astype(np.float32)
    mfccs = (cmn_mel @ dct_basis.T)
    mfcc_mean = np.mean(mfccs, axis=0)           # 12

    f0_mean = float(np.mean(pitches)) if pitches else 0.45
    f0_std = float(np.std(pitches)) if len(pitches) > 1 else 0.05
    c_mean = float(np.mean(centroids)) if centroids else 0.35
    c_std = float(np.std(centroids)) if len(centroids) > 1 else 0.05
    extra = np.array([f0_mean * 3.0, f0_std * 3.0, c_mean * 2.5, c_std * 2.5], dtype=np.float32)  # 4

    vec = np.concatenate([mel_mean, mel_std, mfcc_mean * 0.6, extra]).astype(np.float32)  # 64-D
    norm = float(np.linalg.norm(vec)) + 1e-8
    return (vec / norm).tolist(), "acoustic-64d"


def compute_speaker_embedding(sr: int, raw_samples: np.ndarray):
    voiced, _, _, _ = analyze_voiced_speech(sr, raw_samples)
    target = voiced if voiced.size >= int(sr * 0.28) else raw_samples

    # Normalize amplitude gently for consistent feature extraction
    pk = float(np.max(np.abs(target))) if target.size else 0.0
    if pk > 0.005:
        target = np.clip(target * min(4.5, 0.7 / pk), -1.0, 1.0)

    ext = load_speaker_extractor()
    if ext is not None:
        stream = ext.create_stream()
        stream.accept_waveform(sr, target)
        stream.input_finished()
        if ext.is_ready(stream):
            vec = np.array(ext.compute(stream), dtype=np.float32)
            norm = float(np.linalg.norm(vec)) + 1e-8
            if norm > 1e-6:
                return (vec / norm).tolist(), "campplus-192d"

    return compute_acoustic_voiceprint_64d(sr, target)


def verify_against_profile(sr: int, raw_samples: np.ndarray, profile: dict):
    if not isinstance(profile, dict) or not profile.get("enabled"):
        return {"enforced": False, "verified": True, "score": 1.0}

    raw_samples_list = profile.get("samples") or []
    sample_vecs = []
    for item in raw_samples_list:
        emb = item.get("embedding") if isinstance(item, dict) else item
        if isinstance(emb, list) and len(emb) >= 32:
            v = np.array(emb, dtype=np.float32)
            n = float(np.linalg.norm(v))
            if n > 1e-6:
                sample_vecs.append(v / n)

    if not sample_vecs:
        return {"enforced": False, "verified": True, "score": 1.0}

    vec_list, eng = compute_speaker_embedding(sr, raw_samples)
    probe = np.array(vec_list, dtype=np.float32)
    compatible = [v for v in sample_vecs if v.shape == probe.shape]
    if not compatible:
        # Engine dimension changed (e.g. model upgraded) -> fail-open until re-enrolled
        return {"enforced": False, "verified": True, "score": 1.0, "engineMismatch": True}

    sims = [float(np.dot(probe, v)) for v in compatible]
    max_sim = max(sims)

    centroid = np.mean(np.stack(compatible, axis=0), axis=0)
    c_norm = float(np.linalg.norm(centroid)) + 1e-8
    centroid_sim = float(np.dot(probe, centroid / c_norm))

    combined = 0.62 * max_sim + 0.38 * centroid_sim
    sens = str(profile.get("sensitivity") or "balanced").lower()
    table = NEURAL_THRESHOLDS if eng == "campplus-192d" else ACOUSTIC_THRESHOLDS
    threshold = table.get(sens, table["balanced"])

    return {
        "enforced": True,
        "verified": bool(combined >= threshold),
        "score": round(float(combined), 3),
        "maxScore": round(float(max_sim), 3),
        "threshold": threshold,
        "engine": eng,
    }


def prepare_stt_samples(sr: int, raw_samples: np.ndarray, raw_rms: float, raw_peak: float, wake_mode: bool):
    if wake_mode:
        # Reject quiet residual laptop speaker echo, fan hum, or impulsive clicks
        if raw_rms < 0.0052 or raw_peak < 0.020:
            return None, "Âm lượng dưới ngưỡng gọi trực tiếp"
        _, voiced_sec, speech_ratio, crest = analyze_voiced_speech(sr, raw_samples)
        if voiced_sec < 0.19 or speech_ratio < 0.16:
            return None, "Không phải giọng nói trực tiếp"
        if crest > 14.5 and voiced_sec < 0.34:
            return None, "Tiếng gõ/tạp âm ngắn"
        # Capped gain in wake_mode so background audio from laptop speakers is NOT boosted 12x
        samples = raw_samples
        if raw_peak > 0.015 and raw_peak < 0.55:
            gain = min(3.2, 0.68 / raw_peak)
            samples = np.clip(raw_samples * gain, -1.0, 1.0)
        return samples, None

    # Manual mic mode: forgiving auto-gain for quiet dictation
    if raw_rms < 0.0012 or raw_samples.size < int(sr * 0.15):
        return None, "Không nghe thấy tiếng nói (kiểm tra micro)"
    samples = raw_samples
    if raw_peak > 0.004 and raw_peak < 0.5:
        gain = min(10.0, 0.75 / raw_peak)
        samples = np.clip(raw_samples * gain, -1.0, 1.0)
    return samples, None


def run_stt(wav_path: str, wake_mode: bool = False, voice_profile=None):
    if not wav_path or not os.path.exists(wav_path):
        return {"ok": False, "error": "Không tìm thấy file ghi âm"}

    t0 = time.perf_counter()
    sr, raw_samples, raw_rms, raw_peak = read_wav_raw_float32(wav_path)
    samples, gate_err = prepare_stt_samples(sr, raw_samples, raw_rms, raw_peak, wake_mode)
    if samples is None:
        return {"ok": False, "filtered": True, "error": gate_err}

    text = ""
    engine_used = "sherpa-vi-30m"

    # Tier 1: Ultra-fast lightweight sherpa-onnx Zipformer 30M Vietnamese (~80ms on CPU)
    rec = load_sherpa()
    if rec is not None:
        stream = rec.create_stream()
        stream.accept_waveform(sr, samples)
        rec.decode_streams([stream])
        text = (stream.result.text or "").strip()
    else:
        # Tier 2: Backup faster-whisper if sherpa model not installed
        global _whisper_model
        try:
            if _whisper_model is None:
                from faster_whisper import WhisperModel
                try:
                    _whisper_model = WhisperModel("small", device="cuda", compute_type="float16")
                except Exception:
                    _whisper_model = WhisperModel("small", device="cpu", compute_type="int8")
            segments, _ = _whisper_model.transcribe(
                wav_path,
                language="vi",
                beam_size=1,
                temperature=0.0,
                vad_filter=False,
                condition_on_previous_text=False,
            )
            text = " ".join(s.text.strip() for s in segments if s.text.strip()).strip()
            engine_used = "faster-whisper"
        except Exception as exc:
            return {"ok": False, "error": f"Lỗi STT: {exc}"}

    if not text:
        return {"ok": False, "error": "Chưa nghe rõ lời, thử nói gần mic hơn"}

    low = text.lower()
    formatted = low[0].upper() + low[1:] if len(low) > 1 else low.upper()

    speaker_res = None
    if isinstance(voice_profile, dict) and voice_profile.get("enabled"):
        speaker_res = verify_against_profile(sr, raw_samples, voice_profile)

    out = {
        "ok": True,
        "text": formatted,
        "engine": engine_used,
        "rms": round(raw_rms, 4),
        "ms": int((time.perf_counter() - t0) * 1000),
    }
    if speaker_res is not None:
        out["speaker"] = speaker_res
    return out


def run_enroll_sample(wav_path: str):
    if not wav_path or not os.path.exists(wav_path):
        return {"ok": False, "error": "Không tìm thấy file ghi âm mẫu"}

    t0 = time.perf_counter()
    sr, raw_samples, raw_rms, raw_peak = read_wav_raw_float32(wav_path)
    if raw_samples.size < int(sr * 0.55) or raw_rms < 0.0045 or raw_peak < 0.018:
        return {
            "ok": False,
            "error": "Giọng hơi nhỏ hoặc quá ngắn. Hãy nói rõ câu mẫu cách micro khoảng 25–50cm.",
        }

    voiced, voiced_sec, speech_ratio, _ = analyze_voiced_speech(sr, raw_samples)
    if voiced_sec < 0.35 or voiced.size < int(sr * 0.32):
        return {
            "ok": False,
            "error": "Chưa bắt được rõ tiếng nói. Thử nói lại câu mẫu rõ ràng hơn nhé.",
        }

    # Verify actual speech via STT
    stt_res = run_stt(wav_path, wake_mode=False, voice_profile=None)
    transcript = (stt_res.get("text") or "").strip() if stt_res.get("ok") else ""
    if len(transcript) < 2:
        return {
            "ok": False,
            "error": "Chưa nhận diện được câu nói. Hãy đọc câu mẫu rõ ràng hơn.",
        }

    emb, spk_engine = compute_speaker_embedding(sr, raw_samples)
    return {
        "ok": True,
        "embedding": [round(float(x), 6) for x in emb],
        "speakerEngine": spk_engine,
        "text": transcript,
        "voicedSec": round(float(voiced_sec), 2),
        "speechRatio": round(float(speech_ratio), 2),
        "rms": round(float(raw_rms), 4),
        "ms": int((time.perf_counter() - t0) * 1000),
    }


def load_chotu():
    global _chotu_backend
    if _chotu_backend is not None:
        return _chotu_backend
    model_path = os.path.join(CHOTU_DIR, "chotu_tts_v0_3_int8_all.onnx")
    vocab_path = os.path.join(CHOTU_DIR, "vocab.json")
    if not (os.path.exists(model_path) and os.path.exists(vocab_path)):
        return None
    from chotu_tts import OnnxBackend
    _chotu_backend = OnnxBackend(model_path=model_path, vocab_path=vocab_path)
    return _chotu_backend


def run_tts_en(text: str, voice: str, out_path: str):
    clean = (text or "").strip()
    if not clean:
        return {"ok": False, "error": "Chưa nhập nội dung tiếng Anh"}
    if not out_path:
        return {"ok": False, "error": "Thiếu đường dẫn xuất file WAV"}

    v = voice if voice in ALLOWED_EN_VOICES else "af_heart"
    voice_path = os.path.join(CHOTU_DIR, "voices", f"{v}.bin")
    if not os.path.exists(voice_path):
        return {"ok": False, "error": f"Thiếu file giọng đọc {v}.bin"}

    t0 = time.perf_counter()
    try:
        tts = load_chotu()
        if tts is None:
            return {"ok": False, "error": "Chưa có model Chotu-TTS v0.3 trong .models/chotu-tts-v0.3"}
        audio = tts.synthesize(clean, voice=v, voice_path=voice_path)
        pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with wave.open(out_path, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(int(tts.sample_rate))
            wf.writeframes(pcm.tobytes())
        return {
            "ok": True,
            "path": out_path,
            "voice": v,
            "duration": round(len(audio) / float(tts.sample_rate), 2),
            "ms": int((time.perf_counter() - t0) * 1000),
        }
    except Exception as exc:
        return {"ok": False, "error": f"Lỗi Chotu-TTS: {exc}"}


def main():
    emit({"event": "boot"})
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            if cmd == "warmup":
                rec = load_sherpa()
                spk = load_speaker_extractor()
                emit({
                    "id": req_id,
                    "ok": True,
                    "engine": "sherpa-vi-30m" if rec else "whisper-fallback",
                    "speakerEngine": "campplus-192d" if spk else "acoustic-64d",
                })
            elif cmd == "stt":
                emit({
                    "id": req_id,
                    **run_stt(
                        req.get("path", ""),
                        wake_mode=bool(req.get("wake_mode")),
                        voice_profile=req.get("voice_profile"),
                    ),
                })
            elif cmd == "enroll_sample":
                emit({"id": req_id, **run_enroll_sample(req.get("path", ""))})
            elif cmd == "tts_en":
                emit({"id": req_id, **run_tts_en(req.get("text", ""), req.get("voice", "af_heart"), req.get("out", ""))})
            else:
                emit({"id": req_id, "ok": False, "error": f"Unknown cmd: {cmd}"})
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
