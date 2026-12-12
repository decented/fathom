// Saving a file with <a download> (the export, the ICS file) and the file-input path. Whether the file landed is checked by the runner on disk.
(async () => {
  const r = {};
  await step(r, 'anchorDownload', async () => {
    const blob = new Blob(['fathom spike export ' + Date.now()], { type: 'application/octet-stream' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'fathom-spike-export.txt'; document.body.appendChild(a); a.click(); a.remove();
    await new Promise((x) => setTimeout(x, 3000));
    return { clicked: true };
  });
  await step(r, 'inputFileApi', async () => {
    const input = document.createElement('input'); input.type = 'file';
    const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([1, 2, 3])], 'x.bin'));
    input.files = dt.files;
    return { hasFileApi: typeof File + ' ' + typeof FileReader, dataTransferAssignable: input.files.length === 1, showSaveFilePicker: typeof window.showSaveFilePicker, showOpenFilePicker: typeof window.showOpenFilePicker };
  });
  await post('files', r);
})();
