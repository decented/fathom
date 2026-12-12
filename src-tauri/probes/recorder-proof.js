// Does a recorder test on a Web Audio oscillator stream predict a microphone recording? Same recorder settings as capture.ts and recorder-proof.ts, each source several times.
(async () => {
  const r = {};
  const run = async (stream, ms, slice) => {
    const rec = new MediaRecorder(stream, { mimeType: 'audio/mp4;codecs=mp4a.40.2' });
    const sizes = []; rec.ondataavailable = (e) => { sizes.push(e.data.size); };
    const stopped = new Promise((res) => { rec.onstop = res; });
    rec.start(slice); await new Promise((x) => setTimeout(x, ms)); rec.stop(); await Promise.race([stopped, new Promise((x) => setTimeout(x, 3000))]);
    return sizes;
  };
  const osc = () => { const ctx = new AudioContext(); const o = ctx.createOscillator(); const g = ctx.createGain(); g.gain.value = 0.05; const d = ctx.createMediaStreamDestination(); o.connect(g); g.connect(d); o.start(); return ctx.resume().then(() => ({ stream: d.stream, state: ctx.state, close: () => { o.stop(); ctx.close(); } })); };
  for (let i = 0; i < 3; i++) await step(r, 'oscillator' + i, async () => { const o = await osc(); const sizes = await run(o.stream, 500, 100); o.close(); return { state: o.state, sizes }; }, 15000);
  for (let i = 0; i < 3; i++) await step(r, 'oscillator-long' + i, async () => { const o = await osc(); const sizes = await run(o.stream, 3000, 1000); o.close(); return { state: o.state, sizes }; }, 15000);
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  for (let i = 0; i < 3; i++) await step(r, 'mic' + i, async () => ({ sizes: await run(mic, 500, 100) }), 15000);
  for (let i = 0; i < 2; i++) await step(r, 'mic-long' + i, async () => ({ sizes: await run(mic, 3000, 1000) }), 15000);
  mic.getTracks().forEach((t) => t.stop());
  await post('recorder-proof', r);
})();
