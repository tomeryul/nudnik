// Voice input. Prefers live dictation (words appear while you speak); where the
// browser blocks it, records audio and lets the server transcribe it.
//
// iPhone Home Screen apps have webkitSpeechRecognition but WebKit doesn't let it run
// there ("service-not-allowed", WebKit bug 225298), so they record from the start when
// the server can transcribe. A device where live dictation failed that way is remembered.

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const MIME_TYPES = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
const LIVE_BROKEN = "nudnik.liveDictationBroken";
const homeScreenApp = () => navigator.standalone === true;
const liveKnownBroken = () => { try { return localStorage.getItem(LIVE_BROKEN) === "1"; } catch { return false; } };
const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

export function voiceAvailable({ serverStt }) {
  return (Boolean(SR) && !liveKnownBroken()) || Boolean(serverStt && canRecord());
}

export class VoiceInput {
  constructor({ serverStt, transcribe, lang = "he-IL", onPartial, onLevel }) {
    this.serverStt = serverStt;
    this.transcribe = transcribe;
    this.lang = lang;
    this.onPartial = onPartial || (() => {});
    this.onLevel = onLevel || (() => {});
    this.liveBroken = false;
    this.mode = null;
  }

  /** Starts at once (call it inside the tap): live dictation, or a recording for the server. */
  async start() {
    const record = this.serverStt && canRecord();
    if (SR && !this.liveBroken && !liveKnownBroken() && !(record && homeScreenApp())) {
      try {
        await this.startLive();
        this.mode = "live";
        return "live";
      } catch (e) {
        if (e === "not-allowed" && !record) throw new Error("mic_denied");
        this.liveBroken = true;
        // In a Home Screen app that's WebKit's block, not a "no" from the user: next time, record right away.
        if (homeScreenApp() && ["service-not-allowed", "not-allowed", "timeout"].includes(e)) {
          try { localStorage.setItem(LIVE_BROKEN, "1"); } catch { /* ignore */ }
        }
      }
    }
    if (record) {
      try {
        await this.startRecording();
      } catch (e) {
        if (e?.name === "NotAllowedError") throw new Error("mic_denied");
        throw e;
      }
      this.mode = "record";
      return "record";
    }
    throw new Error("voice_unavailable");
  }

  /** Stop listening and resolve with the final text. */
  async stop() {
    if (this.mode === "live") return await this.stopLive();
    if (this.mode === "record") return await this.stopRecording();
    return "";
  }

  cancel() {
    this.cancelled = true;
    try { this.rec?.abort(); } catch { /* ignore */ }
    try { this.recorder?.state === "recording" && this.recorder.stop(); } catch { /* ignore */ }
    this.cleanupAudio();
    this.mode = null;
  }

  // ---------------------------------------------------------- live dictation
  startLive() {
    return new Promise((resolve, reject) => {
      this.finalText = "";
      this.wanted = true;
      this.cancelled = false;
      let started = false, gaveUp = false;
      const make = () => {
        const rec = new SR();
        rec.lang = this.lang;
        rec.continuous = true;
        rec.interimResults = true;
        rec.onstart = () => {
          if (gaveUp) { try { rec.abort(); } catch { /* ignore */ } return; }
          if (!started) { started = true; resolve(); }
        };
        rec.onresult = (e) => {
          let interim = "";
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const t = e.results[i][0].transcript;
            if (e.results[i].isFinal) this.finalText += (this.finalText && !this.finalText.endsWith(" ") ? " " : "") + t.trim();
            else interim += t;
          }
          this.onPartial((this.finalText + (interim ? " " + interim : "")).trim());
        };
        rec.onerror = (e) => {
          if (!started) reject(e.error || "error");
          else if (e.error === "not-allowed" || e.error === "service-not-allowed") this.wanted = false;
        };
        rec.onend = () => {
          // iOS ends a session after a pause; keep listening until the user taps stop.
          if (this.wanted && started && !this.cancelled) {
            try { this.rec = make(); this.rec.start(); return; } catch { /* fall through */ }
          }
          this.liveDone?.(this.finalText.trim());
        };
        return rec;
      };
      try {
        this.rec = make();
        this.rec.start();
      } catch (e) {
        reject(String(e));
      }
      // The first time, iPhone asks for the mic and for speech recognition: give that
      // time. If it still hasn't started, stop it for good, or it would start later
      // and keep listening (and restarting) in the background.
      setTimeout(() => {
        if (started) return;
        gaveUp = true;
        this.wanted = false;
        try { this.rec?.abort(); } catch { /* ignore */ }
        reject("timeout");
      }, 10_000);
    });
  }

  stopLive() {
    return new Promise((resolve) => {
      this.wanted = false;
      this.liveDone = (text) => { this.mode = null; resolve(text); };
      try { this.rec.stop(); } catch { resolve(this.finalText.trim()); }
      setTimeout(() => resolve(this.finalText.trim()), 2500);
    });
  }

  // ---------------------------------------------------------- recording
  async startRecording() {
    this.cancelled = false;
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const mimeType = MIME_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
    this.recorder = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined);
    this.chunks = [];
    this.recorder.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.recorder.start(250);
    this.startedAt = Date.now();
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      const src = this.ctx.createMediaStreamSource(this.stream);
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const loop = () => {
        if (!this.recorder || this.recorder.state !== "recording") return;
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
        this.onLevel(Math.min(1, peak / 64));
        this.raf = requestAnimationFrame(loop);
      };
      loop();
    } catch { /* level meter is optional */ }
    this.autoStop = setTimeout(() => this.onAutoStop?.(), 90_000);
  }

  stopRecording() {
    return new Promise((resolve, reject) => {
      clearTimeout(this.autoStop);
      const rec = this.recorder;
      rec.onstop = async () => {
        const type = rec.mimeType || "audio/mp4";
        const blob = new Blob(this.chunks, { type });
        this.cleanupAudio();
        this.mode = null;
        if (this.cancelled) return resolve("");
        if (Date.now() - this.startedAt < 600 || blob.size < 1000) return resolve("");
        try {
          const out = await this.transcribe(blob);
          resolve(out.text || "");
        } catch (e) {
          reject(e);
        }
      };
      rec.stop();
    });
  }

  cleanupAudio() {
    cancelAnimationFrame(this.raf);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.ctx?.close?.().catch(() => {});
    this.ctx = null;
    this.onLevel(0);
  }
}
