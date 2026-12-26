const api = window.teacherPet;
const orb = document.getElementById("pet-orb");
const svgHost = document.getElementById("pet-svg-host");
const wakeDot = document.getElementById("pet-wake-dot");

let uiConfig = { skin: "owl", color: "#d64631", glasses: true, hat: false, classroomMode: false, wakeWordEnabled: true };
let petState = "idle";

let dragPointerId = null;
let voicePointerId = null;
let dragMoved = false;
let startScreenX = 0;
let startScreenY = 0;
let singleClickTimer = null;

let isStartingVoice = false;
let pendingStopVoice = false;
let isRecordingVoice = false;
let voiceRecorder = null;

// Hands-free wake-word ("Cú ơi...", "Bé Cú ơi...", "Trợ lý ơi...")
let wakeListener = null;
let voiceProfileState = { enabled: false, enrolled: false, sensitivity: "balanced" };
let awakeUntilMs = 0;
let onscreenVisible = false;
let awakeResetTimer = null;

function isWakeEnabled() {
  return uiConfig.wakeWordEnabled !== false && !uiConfig.classroomMode;
}

function updateWakeVisual() {
  if (!wakeDot) return;
  const active = Boolean(wakeListener && wakeListener.running && !wakeListener.paused && isWakeEnabled());
  const awakeNow = Date.now() < awakeUntilMs;
  wakeDot.classList.toggle("hidden", !active);
  wakeDot.classList.toggle("awake", active && (awakeNow || onscreenVisible));
}

function render() {
  svgHost.innerHTML = window.renderPetSvg(uiConfig, petState);
  orb.classList.remove("state-idle", "state-running", "state-needs_input", "state-ready", "state-blocked", "state-listening");
  orb.classList.add(`state-${petState}`);
  orb.classList.toggle("dimmed", Boolean(uiConfig.classroomMode));
  updateWakeVisual();
}

function armAwakeWindow(ms = 12000) {
  awakeUntilMs = Date.now() + ms;
  if (awakeResetTimer) clearTimeout(awakeResetTimer);
  awakeResetTimer = setTimeout(() => {
    if (Date.now() >= awakeUntilMs && petState === "listening" && !isRecordingVoice) {
      petState = "idle";
      render();
    } else {
      updateWakeVisual();
    }
  }, ms + 80);
  updateWakeVisual();
}

async function syncWakeListener() {
  if (isWakeEnabled()) {
    const sens = (voiceProfileState && voiceProfileState.sensitivity) || uiConfig.wakeSensitivity || "balanced";
    if (!wakeListener) {
      wakeListener = new window.WakeWordListener({
        sensitivity: sens,
        onTranscript: (text, meta) => handleWakeTranscript(text, meta),
        onLevel: (lvl) => {
          if (isRecordingVoice) return;
          if (Date.now() < awakeUntilMs && lvl > 0.15) {
            orb.style.transform = `scale(${(1 + Math.min(0.1, lvl * 0.08)).toFixed(3)})`;
          } else {
            orb.style.transform = "";
          }
        },
        onError: () => updateWakeVisual(),
      });
    } else {
      wakeListener.setSensitivity(sens);
    }
    if (!wakeListener.running) {
      await wakeListener.start();
    } else if (!isRecordingVoice) {
      wakeListener.resume();
    }
  } else if (wakeListener && wakeListener.running) {
    await wakeListener.stop();
  }
  updateWakeVisual();
}

function handleWakeTranscript(text, meta = {}) {
  if (!text || isRecordingVoice) return;
  const inDirectConversation = Date.now() < awakeUntilMs || onscreenVisible;

  // Biometric Speaker Verification Gate (Siri / Bixby style Voice ID)
  const spk = meta && meta.speaker;
  if (spk && spk.enforced && !spk.verified) {
    return;
  }

  const parsed = window.parseNaturalCall(text, uiConfig.name || "", {
    inConversation: inDirectConversation,
  });

  // Case 0: Instant Bye-Bye / Tạm biệt -> auto-close Popup + HUD + mini farewell bubble (<10ms!)
  if (parsed.farewell) {
    awakeUntilMs = 0;
    orb.style.transform = "";
    window.playWakeChime("dismiss");
    petState = "idle";
    render();
    if (api.quickAction) api.quickAction({ type: "bye" });
    else api.closeOnScreen();
    return;
  }

  // Friendly voice dismiss while screen card is open
  if (parsed.dismiss && inDirectConversation) {
    awakeUntilMs = 0;
    orb.style.transform = "";
    window.playWakeChime("dismiss");
    if (api.screenAbort) api.screenAbort();
    if (api.screenClearHud) api.screenClearHud();
    api.closeOnScreen();
    petState = "idle";
    render();
    return;
  }

  // Case A: User called "Chào Cú" / "Cú ơi" / "Em ơi" / "Trợ lý ơi"
  if (parsed.matched) {
    window.playWakeChime("wake");
    if (parsed.wakeOnly || parsed.greet) {
      // Instant compact greeting mini-bubble (avoids Popup & Workspace!) + listen 12s
      petState = "listening";
      armAwakeWindow(12000);
      render();
      if (api.quickAction) api.quickAction({ type: "greet" });
      else if (api.wakeAck) api.wakeAck();
      return;
    }

    // Instant local quick action ("Cú ơi bấm giờ 3 phút", "Cú ơi slide tiếp", "Cú ơi đọc tiếng Anh...")
    if (parsed.action && api.quickAction) {
      armAwakeWindow(10000);
      petState = "ready";
      render();
      api.quickAction(parsed.action);
      return;
    }

    // 1-shot natural call: "Cú ơi nút này là gì?" -> answer immediately!
    armAwakeWindow(15000);
    petState = "running";
    render();
    const cmd = parsed.command;
    const asksFileWork = /(tạo file|xuất file|lập bảng excel|soạn giáo án|tạo phiếu|tạo đề|chấm bài|mở lớp)/.test(cmd.toLowerCase());
    api.petVoiceText({ text: cmd, isScreenQuestion: !asksFileWork, fromWakeWord: true });
    return;
  }

  // Case B: Already awake (just greeted or screen card is open) -> follow-up naturally
  if (inDirectConversation) {
    if (parsed.greet) {
      window.playWakeChime("wake");
      armAwakeWindow(12000);
      if (api.quickAction) api.quickAction({ type: "greet" });
      return;
    }
    const directAct = window.parseQuickAction ? window.parseQuickAction(text) : null;
    if (directAct && api.quickAction) {
      window.playWakeChime("wake");
      armAwakeWindow(10000);
      api.quickAction(directAct);
      return;
    }
    const clean = String(text).trim();
    if (clean.split(/\s+/).length < 2 && clean.length < 5) return;
    armAwakeWindow(15000);
    petState = "running";
    render();
    api.petVoiceText({ text: clean, isScreenQuestion: true, fromWakeWord: true });
  }
}

orb.addEventListener("contextmenu", (e) => e.preventDefault());

orb.addEventListener("pointerdown", (e) => {
  if (e.button === 0) {
    dragPointerId = e.pointerId;
    dragMoved = false;
    startScreenX = e.screenX;
    startScreenY = e.screenY;
    try { orb.setPointerCapture(e.pointerId); } catch {}
    api.startPetDrag();
  } else if (e.button === 2) {
    e.preventDefault();
    voicePointerId = e.pointerId;
    try { orb.setPointerCapture(e.pointerId); } catch {}
    startVoice();
  }
});

orb.addEventListener("pointermove", (e) => {
  if (dragPointerId !== e.pointerId) return;
  if ((e.buttons & 1) === 0) {
    finishPointer(e);
    return;
  }
  if (!dragMoved && (Math.abs(e.screenX - startScreenX) > 3 || Math.abs(e.screenY - startScreenY) > 3)) {
    dragMoved = true;
  }
  if (dragMoved) api.dragPetMove();
});

function finishPointer(e) {
  if (dragPointerId === e.pointerId) {
    dragPointerId = null;
    try { orb.releasePointerCapture(e.pointerId); } catch {}
    api.endPetDrag();
    if (!dragMoved) {
      // Single click -> Popup, Double click -> Quick Look at Screen!
      if (singleClickTimer) {
        clearTimeout(singleClickTimer);
        singleClickTimer = null;
        window.playWakeChime("wake");
        armAwakeWindow(15000);
        api.triggerScreenQA();
      } else {
        singleClickTimer = setTimeout(() => {
          singleClickTimer = null;
          api.togglePopup("drawer");
        }, 220);
      }
    }
  }
  if (voicePointerId === e.pointerId) {
    voicePointerId = null;
    try { orb.releasePointerCapture(e.pointerId); } catch {}
    stopVoice();
  }
}

orb.addEventListener("pointerup", finishPointer);
orb.addEventListener("pointercancel", finishPointer);

// Native OS Drag-and-Drop onto Pet circle
["dragenter", "dragover"].forEach((ev) => {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    e.stopPropagation();
    orb.classList.add("drag-over");
  });
});

["dragleave", "drop"].forEach((ev) => {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    e.stopPropagation();
    orb.classList.remove("drag-over");
  });
});

document.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const fullPath = api.getPathForFile(file);
  if (!fullPath) return;
  api.petDroppedFile({ path: fullPath, name: file.name });
});

// Race-proof Manual Voice Capture on Pet Orb (Right-Click Hold or Alt+V)
async function startVoice() {
  if (isRecordingVoice || isStartingVoice) return;
  isStartingVoice = true;
  pendingStopVoice = false;
  if (wakeListener) wakeListener.pause();
  try {
    const rec = new window.VoiceRecorder((lvl) => {
      if (!isRecordingVoice) return;
      orb.style.transform = `scale(${(1 + lvl * 0.14).toFixed(3)})`;
    });
    await rec.start();
    voiceRecorder = rec;
    isStartingVoice = false;
    isRecordingVoice = true;
    petState = "listening";
    render();
    if (pendingStopVoice) {
      pendingStopVoice = false;
      await stopVoice();
    }
  } catch {
    isStartingVoice = false;
    pendingStopVoice = false;
    petState = "blocked";
    render();
    if (wakeListener && isWakeEnabled()) wakeListener.resume();
  }
}

async function stopVoice() {
  if (isStartingVoice) {
    pendingStopVoice = true;
    return;
  }
  if (!isRecordingVoice || !voiceRecorder) return;

  isRecordingVoice = false;
  orb.style.transform = "";
  petState = "running";
  render();

  const rec = voiceRecorder;
  voiceRecorder = null;
  const wav = await rec.stop();
  if (wakeListener && isWakeEnabled()) wakeListener.resume();

  if (!wav) {
    petState = "idle";
    render();
    return;
  }

  const stt = await api.transcribeVoice(wav);
  if (stt && stt.ok && stt.text) {
    const parsed = window.parseNaturalCall(stt.text, uiConfig.name || "");
    const cleanText = parsed.matched && parsed.command ? parsed.command : stt.text;
    const low = cleanText.toLowerCase();
    const isScreenQuestion = /(màn hình|đoạn này|trang này|câu này|cái này|chỗ này|nút này|bảng này|ô này|đang chỉ|đang mở|giải thích|dịch)/.test(low);
    api.petVoiceText({ text: cleanText, isScreenQuestion });
  } else {
    petState = "idle";
    render();
  }
}

api.onToggleVoice(() => {
  if (isRecordingVoice || isStartingVoice) stopVoice();
  else startVoice();
});

api.onPetState(({ state }) => {
  if (isRecordingVoice) return;
  petState = state || "idle";
  if (state === "ready" && onscreenVisible) {
    armAwakeWindow(15000);
  }
  render();
});

if (api.onOnScreenVisibility) {
  api.onOnScreenVisibility(({ visible }) => {
    onscreenVisible = Boolean(visible);
    if (!onscreenVisible) awakeUntilMs = 0;
    updateWakeVisual();
  });
}

let petAudioPlayer = null;
if (api.onPlayAudio) {
  api.onPlayAudio((payload) => {
    if (!payload) return;
    if (wakeListener) wakeListener.armEchoGuard(1100);
    if (payload.chime && window.playWakeChime) {
      window.playWakeChime(payload.chime);
    }
    if (payload.base64) {
      if (petAudioPlayer) { try { petAudioPlayer.pause(); } catch {} }
      petAudioPlayer = new Audio(`data:audio/wav;base64,${payload.base64}`);
      petAudioPlayer.addEventListener("loadedmetadata", () => {
        if (wakeListener && Number.isFinite(petAudioPlayer.duration)) {
          wakeListener.armEchoGuard(petAudioPlayer.duration * 1000 + 850);
        }
      });
      petAudioPlayer.addEventListener("ended", () => {
        if (wakeListener) wakeListener.armEchoGuard(750);
      });
      petAudioPlayer.play().catch(() => {});
    }
  });
}

if (api.onVoiceEchoGuard) {
  api.onVoiceEchoGuard((payload) => {
    if (wakeListener) wakeListener.armEchoGuard(payload && payload.durationMs);
  });
}

if (api.onVoiceProfileUpdated) {
  api.onVoiceProfileUpdated((prof) => {
    if (prof) {
      voiceProfileState = { ...voiceProfileState, ...prof };
      if (wakeListener && prof.sensitivity) wakeListener.setSensitivity(prof.sensitivity);
    }
  });
}

if (api.onVoicePause) {
  api.onVoicePause(({ paused }) => {
    if (!wakeListener) return;
    if (paused) wakeListener.pause();
    else if (!isRecordingVoice && isWakeEnabled()) wakeListener.resume();
    updateWakeVisual();
  });
}

api.onConfigUpdated(({ uiConfig: next }) => {
  if (next && Object.keys(next).length) {
    uiConfig = { ...uiConfig, ...next };
    render();
    void syncWakeListener();
  }
});

if (api.onTourState) {
  api.onTourState((st) => {
    orb.classList.toggle("tour-glow", Boolean(st && st.active && st.step === 1));
  });
}

(async () => {
  const data = await api.getInitData();
  if (data.uiConfig) uiConfig = { ...uiConfig, ...data.uiConfig };
  if (data.voiceProfile) voiceProfileState = { ...voiceProfileState, ...data.voiceProfile };
  render();
  void syncWakeListener();
})();
