// Only the operator's same-origin file or this exact opt-in Core build can run.
// Do not accept script URLs or executable files supplied by a character pack.
const integrity = 'sha384-zdXMlh3g5yL8ulftKAG37hNjaUKxKM5sulBPaRauSzMNO8sf8HWIVjUAV60vt7MW';
let loading: Promise<void> | undefined;
export function loadOfficialCore() {
  if (window.Live2DCubismCore) return Promise.resolve();
  if (!loading) {
    loading = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      const finish = () => {
        clearTimeout(timer);
        if (window.Live2DCubismCore) resolve();
        else {
          script.remove();
          loading = undefined;
          reject(Error('官方运行库不可用或版本已变更'));
        }
      };
      const timer = window.setTimeout(finish, 20000);
      script.crossOrigin = 'anonymous';
      script.referrerPolicy = 'no-referrer';
      script.integrity = integrity;
      script.onload = script.onerror = finish;
      script.src = 'https://cubism.live2d.com/sdk-web/core/06/live2dcubismcore.min.js';
      document.head.appendChild(script);
    });
  }
  return loading;
}

export function onlineCoreEnabled(userId: string) {
  try { return !!userId && localStorage.getItem('pilgrim.live2d.online.' + userId) === 'yes'; }
  catch { return false; }
}
