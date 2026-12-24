(() => {
  if (window.parent === window) return;
  let initialized = false;
  window.addEventListener('message', (event) => {
    if (initialized) return;
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.__agentmeshBenchInit !== true || typeof data.html !== 'string') return;
    initialized = true;
    document.open();
    document.write(data.html);
    document.close();
  });
  window.parent.postMessage({ __agentmeshBenchReady: true }, '*');
})();
