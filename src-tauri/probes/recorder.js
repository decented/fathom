// Which MediaRecorder configurations actually produce bytes.
(async () => {
  const r = {};
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const attempt = async (name, mime, slice) => step(r, name, async () => {
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = []; const events = [];
    rec.ondataavailable = (e) => { chunks.push(e.data.size); };
    rec.onerror = (e) => events.push('error:' + (e.error && e.error.message));
    rec.onstart = () => events.push('start'); rec.onpause = () => events.push('pause');
    const stopped = new Promise((res) => { rec.onstop = () => { events.push('stop'); res(); }; });
    if (slice) rec.start(slice); else rec.start();
    await new Promise((x) => setTimeout(x, 2500)); rec.stop();
    await Promise.race([stopped, new Promise((x) => setTimeout(x, 4000))]);
    return { mimeType: rec.mimeType, state: rec.state, chunks, events };
  }, 12000);
  await attempt('default-noSlice', undefined, 0);
  await attempt('default-slice1000', undefined, 1000);
  await attempt('mp4aac-noSlice', 'audio/mp4;codecs=mp4a.40.2', 0);
  await attempt('mp4-slice500', 'audio/mp4', 500);
  stream.getTracks().forEach((t) => t.stop());
  r.trackInfo = { note: 'see above' };
  await post('recorder', r);
})();
