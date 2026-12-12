// inside the Antiplex app (iframe): hide the workspace's own header bits
if (window.top !== window && /[?&]embed\b/.test(location.search)) document.documentElement.classList.add('ax-embed');
