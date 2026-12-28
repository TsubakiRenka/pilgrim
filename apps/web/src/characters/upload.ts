import { ApiError, getActiveAgentId, getCsrfToken } from '../api/client';

// XHR reports upload progress without buffering the File in JavaScript.
export function uploadCharacter<T>(file: File, mode: 'preview' | 'import',
  signal: AbortSignal, progress: (value: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/characters/packs/' + mode);
    const csrf = getCsrfToken(), agent = getActiveAgentId();
    if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf);
    if (agent) xhr.setRequestHeader('X-Agent-Id', agent);
    xhr.responseType = 'json';
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) progress(Math.floor(100 * e.loaded / e.total));
    };
    xhr.onload = () => {
      if (xhr.status === 401) window.dispatchEvent(new CustomEvent('companion:unauthorized'));
      if (xhr.status === 413) reject(Error('服务器或反向代理拒绝了文件大小，请检查代理上传设置'));
      else if (xhr.status >= 200 && xhr.status < 300 && xhr.response) resolve(xhr.response);
      else reject(new ApiError(xhr.status, xhr.response));
    };
    xhr.onerror = () => reject(Error('上传中断，请检查网络并重试'));
    xhr.onabort = () => reject(Error('已取消上传'));
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}
