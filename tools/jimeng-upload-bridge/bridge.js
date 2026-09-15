(() => {
  "use strict";

  const markReady = () => {
    document.documentElement?.setAttribute("data-starforge-jimeng-upload-bridge", "input-file-v1");
  };

  try {
    Object.defineProperty(window, "showOpenFilePicker", {
      configurable: false,
      enumerable: false,
      value: undefined,
      writable: false,
    });
  } catch {
    try {
      window.showOpenFilePicker = undefined;
    } catch {
      return;
    }
  }

  if (typeof window.showOpenFilePicker !== "undefined") return;
  if (document.documentElement) {
    markReady();
    return;
  }

  const observer = new MutationObserver(() => {
    if (!document.documentElement) return;
    observer.disconnect();
    markReady();
  });
  observer.observe(document, { childList: true });
})();
