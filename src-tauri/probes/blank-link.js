// A full-window target=_blank link to an unresolvable https address, for a real pointer click (the page cannot make a trusted click itself): run the shell with this script as
// FATHOM_SPIKE_SCRIPT and FATHOM_SPIKE_NO_OPEN=1, click the window (`xdotool search --name '^Fathom$'`, `xdotool mousemove --window <id> 500 400 click 1`), then read /__log.
setTimeout(() => {
  const a = document.createElement('a');
  a.href = 'https://example.invalid/clicked'; a.target = '_blank'; a.rel = 'noopener';
  a.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff'; a.textContent = 'x';
  document.body.appendChild(a);
}, 2500);
