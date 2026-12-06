/**
 * RFC 2047 MIME 头部解码。
 * @module utils/mimeHeader
 *
 * 邮件主题等头部字段里的非 ASCII 字符会被编码成：
 *   =?utf-8?b?5Liq5Lq6IE1pY3Jvc29mdCDluJDmiL7lronlhajku6PnoIE=?=
 *   =?gb2312?q?=D6=D0=CE=C4?=
 * Workers 的 headers.get('subject') 返回的是原始未解码值，
 * 直接入库/显示就会出现乱码串，这里统一还原成可读文本。
 */

// 常见 charset → TextDecoder 标签映射
function resolveDecoder(charset) {
  const cs = String(charset || '').toLowerCase();
  if (cs.includes('gbk') || cs.includes('gb2312') || cs.includes('gb18030') || cs.includes('gb_2312')) return 'gbk';
  if (cs.includes('big5')) return 'big5';
  if (cs.includes('iso-8859-1') || cs.includes('latin1') || cs.includes('windows-1252')) return 'iso-8859-1';
  if (cs.includes('shift_jis') || cs.includes('sjis')) return 'shift_jis';
  if (cs.includes('euc-kr')) return 'euc-kr';
  return 'utf-8';
}

/**
 * 解码单个 encoded-word 的载荷。
 * @param {string} text - 编码后的文本
 * @param {string} encoding - 'B'（base64）或 'Q'（quoted-printable）
 * @returns {Uint8Array} 原始字节
 */
function decodePayload(text, encoding) {
  if (String(encoding).toUpperCase() === 'B') {
    const bin = atob(String(text).replace(/\s+/g, ''));
    return Uint8Array.from(bin, c => c.charCodeAt(0));
  }

  // Q 编码：下划线代表空格，=XX 是十六进制字节
  const s = String(text).replace(/_/g, ' ');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && i + 2 < s.length) {
      const hex = s.slice(i + 1, i + 3);
      const code = parseInt(hex, 16);
      if (Number.isFinite(code)) {
        out.push(code);
        i += 2;
        continue;
      }
    }
    out.push(s.charCodeAt(i));
  }
  return new Uint8Array(out);
}

/**
 * 安全构造 TextDecoder。
 * Workers 运行时并非所有 charset 都可用（例如 gbk 在部分环境不可用），
 * 构造失败时返回 null，由调用方降级处理。
 * @param {string} label - 编码标签
 * @returns {TextDecoder|null}
 */
function makeDecoder(label) {
  try {
    return new TextDecoder(label, { fatal: false });
  } catch (_) {
    return null;
  }
}

/**
 * 解码 MIME 编码的头部字段（RFC 2047）。
 * @param {string} input - 原始头部值
 * @returns {string} 解码后的可读文本
 */
export function decodeMimeHeader(input) {
  const raw = String(input == null ? '' : input);
  if (!raw || raw.indexOf('=?') === -1) return raw;

  // RFC 2047：相邻 encoded-word 之间的空白应被丢弃
  const joined = raw.replace(/\?=\s+=\?/g, '?==?');

  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset, encoding, text) => {
    try {
      const bytes = decodePayload(text, encoding);

      // 先尝试声明的 charset；不可用时退回 utf-8；再不行保持原样
      const target = resolveDecoder(charset);
      let decoder = makeDecoder(target);
      if (!decoder && target !== 'utf-8') decoder = makeDecoder('utf-8');
      if (!decoder) return whole;

      return decoder.decode(bytes);
    } catch (_) {
      return whole;
    }
  });
}

export default { decodeMimeHeader };
