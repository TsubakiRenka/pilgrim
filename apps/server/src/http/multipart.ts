import { AppError } from '../lib/errors.js';

export interface MultipartFile {
  fieldName: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

/**
 * 极简单文件 multipart/form-data 解析（不引入额外依赖）。
 * 仅接受首个带 filename 的文件字段；拒绝格式错误/缺少 boundary。
 */
export function parseMultipartSingle(body: Buffer, contentType: string | undefined): MultipartFile {
  const ct = contentType ?? '';
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  const boundary = (m?.[1] ?? m?.[2] ?? '').trim();
  if (!ct.toLowerCase().startsWith('multipart/form-data') || !boundary) {
    throw AppError.validation('缺少 multipart boundary');
  }
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  let pos = body.indexOf(delimiter);
  if (pos < 0) throw AppError.validation('multipart 格式错误');
  while (pos >= 0) {
    let start = pos + delimiter.length;
    // 结束标记 --boundary--
    if (body.subarray(start, start + 2).toString('ascii') === '--') break;
    if (body.subarray(start, start + 2).toString('ascii') === '\r\n') start += 2;
    const next = body.indexOf(delimiter, start);
    if (next < 0) break;
    let partEnd = next;
    // 去掉分隔符前的 CRLF
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) partEnd -= 2;
    const part = body.subarray(start, partEnd);
    const hs = part.indexOf(headerSep);
    if (hs >= 0) {
      const headerText = part.subarray(0, hs).toString('utf8');
      const data = Buffer.from(part.subarray(hs + 4));
      const disp = /content-disposition:[^\r\n]*/i.exec(headerText)?.[0] ?? '';
      const nameMatch = /name="([^"]*)"/i.exec(disp);
      const filenameMatch = /filename="([^"]*)"/i.exec(disp);
      if (filenameMatch) {
        const partCt = /content-type:\s*([^\r\n;]+)/i.exec(headerText)?.[1]?.trim() ?? 'application/octet-stream';
        if (!data.length) throw AppError.validation('上传文件为空');
        return {
          fieldName: nameMatch?.[1] ?? 'file',
          filename: filenameMatch[1] ?? 'upload.bin',
          contentType: partCt,
          data,
        };
      }
    }
    pos = next;
  }
  throw AppError.validation('未找到上传文件字段');
}