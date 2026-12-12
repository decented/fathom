(async () => {
  const r = {};
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const t = stream.getAudioTracks()[0];
  r.track = { label: t.label, readyState: t.readyState, muted: t.muted, enabled: t.enabled, settings: t.getSettings() };
  await step(r, 'levels', async () => {
    const ctx = new AudioContext(); const src = ctx.createMediaStreamSource(stream); const an = ctx.createAnalyser(); src.connect(an);
    const buf = new Float32Array(an.fftSize); let max = 0;
    for (let i = 0; i < 20; i++) { await new Promise((x) => setTimeout(x, 100)); an.getFloatTimeDomainData(buf); for (const v of buf) max = Math.max(max, Math.abs(v)); }
    return { ctxState: ctx.state, sampleRate: ctx.sampleRate, peak: max };
  });
  await step(r, 'recorderEvents', async () => {
    const rec = new MediaRecorder(stream, { mimeType: 'audio/mp4' }); const log = [];
    for (const ev of ['start', 'stop', 'dataavailable', 'error', 'pause', 'resume']) rec.addEventListener(ev, (e) => log.push(ev + (e.data ? ':' + e.data.size : '') + (e.error ? ':' + e.error.message : '')));
    rec.start(); await new Promise((x) => setTimeout(x, 2000)); rec.requestData(); await new Promise((x) => setTimeout(x, 500)); rec.stop(); await new Promise((x) => setTimeout(x, 1500));
    return { log, bitsPerSecond: rec.audioBitsPerSecond };
  });
  stream.getTracks().forEach((x) => x.stop());
  await post('mic', r);
})();
