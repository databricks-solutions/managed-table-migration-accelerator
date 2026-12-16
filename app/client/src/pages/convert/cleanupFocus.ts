/** Cancel synchronously: a final read may resolve before the next React commit. */
export function watchCleanupFocus(cancel: () => void, refresh: () => void) {
  function onReturn() {
    cancel();
    if (document.visibilityState === 'visible') refresh();
  }
  window.addEventListener('blur', cancel);
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  return () => {
    window.removeEventListener('blur', cancel);
    window.removeEventListener('focus', onReturn);
    document.removeEventListener('visibilitychange', onReturn);
  };
}
