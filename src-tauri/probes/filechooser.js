// Opens the system file chooser from an <input type=file> the person clicks. A driver (xdotool) clicks the overlay, picks a file in the dialog, and this posts what the page then read.
(() => {
  const label = document.createElement('label');
  label.style.cssText = 'position:fixed;top:0;left:0;width:300px;height:200px;z-index:2147483647;background:#fc0;display:block';
  label.textContent = 'spike: choose file';
  const input = document.createElement('input'); input.type = 'file'; input.style.cssText = 'position:absolute;inset:0;opacity:0;width:100%;height:100%';
  label.appendChild(input); document.body.appendChild(label);
  input.addEventListener('change', async () => {
    const f = input.files[0];
    post('filechooser', { name: f && f.name, size: f && f.size, text: f && (await f.text()).slice(0, 80) });
  });
  post('filechooser-ready', { ready: true });
})();
