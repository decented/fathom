// Microphone and camera: getUserMedia, then a 3 s audio recording with the first type capture.ts would pick, played back.
(async () => {
  const r = {};
  const RANK = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
  await step(r, 'api', async () => ({ mediaDevices: typeof navigator.mediaDevices, getUserMedia: navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia, secure: isSecureContext, devices: navigator.mediaDevices ? (await navigator.mediaDevices.enumerateDevices()).map((d) => d.kind + ':' + (d.label ? 'labelled' : 'unlabelled')) : null }));
  let blob, mime;
  await step(r, 'recordAudio3s', async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mime = RANK.find((m) => MediaRecorder.isTypeSupported(m));
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = []; rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((res) => { rec.onstop = res; });
    rec.start(1000); await new Promise((x) => setTimeout(x, 3000)); rec.stop(); await stopped;
    stream.getTracks().forEach((t) => t.stop());
    blob = new Blob(chunks, { type: rec.mimeType });
    return { picked: mime, recorderMime: rec.mimeType, bytes: blob.size, chunks: chunks.length };
  }, 30000);
  await step(r, 'playBack', async () => {
    if (!blob) throw new Error('no recording');
    const a = document.createElement('audio'); a.src = URL.createObjectURL(blob); a.muted = true;
    await new Promise((res, rej) => { a.onloadedmetadata = res; a.onerror = () => rej(new Error('audio element error ' + (a.error && a.error.code))); setTimeout(() => rej(new Error('no metadata in 8 s')), 8000); });
    const meta = { duration: a.duration };
    await a.play(); await new Promise((x) => setTimeout(x, 1200));
    return { ...meta, currentTimeAfter1_2s: a.currentTime, advanced: a.currentTime > 0.5 };
  }, 30000);
  await step(r, 'canPlayType', async () => {
    const a = document.createElement('audio'), v = document.createElement('video');
    const audio = ['audio/webm; codecs="opus"', 'audio/mp4; codecs="mp4a.40.2"', 'audio/mp4', 'audio/ogg; codecs="opus"', 'audio/wav', 'audio/mpeg'];
    const video = ['video/webm; codecs="vp9,opus"', 'video/webm; codecs="vp8,opus"', 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"'];
    return { audio: Object.fromEntries(audio.map((t) => [t, a.canPlayType(t) || 'no'])), video: Object.fromEntries(video.map((t) => [t, v.canPlayType(t) || 'no'])) };
  });
  await step(r, 'pcmToWav3s', async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new AudioContext(); const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1); const chunks = [];
    proc.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(proc); proc.connect(ctx.destination);
    await new Promise((x) => setTimeout(x, 3000));
    proc.disconnect(); src.disconnect(); stream.getTracks().forEach((t) => t.stop());
    const n = chunks.reduce((a, c) => a + c.length, 0); const pcm = new Int16Array(n); let o = 0;
    for (const c of chunks) for (const f of c) pcm[o++] = Math.max(-1, Math.min(1, f)) * 0x7fff;
    const wav = new DataView(new ArrayBuffer(44 + pcm.length * 2)); const w = (p, s) => [...s].forEach((ch, i) => wav.setUint8(p + i, ch.charCodeAt(0)));
    w(0, 'RIFF'); wav.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVEfmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true); wav.setUint32(24, ctx.sampleRate, true); wav.setUint32(28, ctx.sampleRate * 2, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true); w(36, 'data'); wav.setUint32(40, pcm.length * 2, true);
    new Int16Array(wav.buffer, 44).set(pcm);
    const blob = new Blob([wav], { type: 'audio/wav' });
    const a = document.createElement('audio'); a.src = URL.createObjectURL(blob); a.muted = true;
    await new Promise((res, rej) => { a.onloadedmetadata = res; a.onerror = () => rej(new Error('audio error ' + (a.error && a.error.code))); });
    await a.play(); await new Promise((x) => setTimeout(x, 1200)); ctx.close();
    return { sampleRate: ctx.sampleRate, seconds: n / ctx.sampleRate, wavBytes: blob.size, duration: a.duration, currentTimeAfter1_2s: a.currentTime, played: a.currentTime > 0.5 };
  }, 30000);
  await step(r, 'cameraStream', async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
    const t = stream.getVideoTracks()[0]; const s = t.getSettings();
    const v = document.createElement('video'); v.muted = true; v.srcObject = stream; await v.play();
    await new Promise((x) => setTimeout(x, 800));
    const out = { label: t.label, settings: { w: s.width, h: s.height, fps: s.frameRate }, videoWidth: v.videoWidth, videoHeight: v.videoHeight };
    stream.getTracks().forEach((t) => t.stop()); return out;
  }, 30000);
  await post('media', r);
})();
