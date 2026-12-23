import { useMemo } from 'react';
import QRCode from '../lib/qr/index.js';

/** Encode locally: the login URL is never opened or sent to a QR service. */
export function LoginQr({ value }: { value: string }) {
  const matrix = useMemo(() => {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || !(url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com')) || url.username || url.password || value.length > 2048 || /[^\x20-\x7e]/.test(value)) return null;
      const qr = new QRCode(-1, 0); // M error correction
      qr.addData(value); qr.make();
      const size = qr.getModuleCount();
      let path = '';
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (qr.isDark(y, x)) path += `M${x+4} ${y+4}h1v1h-1z`;
      return { size: size + 8, path };
    } catch { return null; }
  }, [value]);
  if (!matrix) return <p role="alert">登录二维码无效，请重新生成。</p>;
  return <svg role="img" aria-label="B站登录二维码" viewBox={`0 0 ${matrix.size} ${matrix.size}`} className="mx-auto h-auto w-full max-w-[256px]" shapeRendering="crispEdges"><rect width={matrix.size} height={matrix.size} fill="white"/><path d={matrix.path} fill="black"/></svg>;
}
