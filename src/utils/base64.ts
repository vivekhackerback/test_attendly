const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Encodes a UTF-8 string to Base64 without relying on Node's global Buffer.
 */
export function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let output = '';

  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const hasB2 = i + 1 < bytes.length;
    const hasB3 = i + 2 < bytes.length;
    const b2 = hasB2 ? bytes[i + 1] : 0;
    const b3 = hasB3 ? bytes[i + 2] : 0;

    const triplet = (b1 << 16) | (b2 << 8) | b3;

    output += BASE64_CHARS[(triplet >> 18) & 0x3f];
    output += BASE64_CHARS[(triplet >> 12) & 0x3f];
    output += hasB2 ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '=';
    output += hasB3 ? BASE64_CHARS[triplet & 0x3f] : '=';
  }

  return output;
}

/**
 * Decodes a Base64 string into a UTF-8 string without relying on Node's Buffer.
 */
export function base64ToUtf8(base64: string): string {
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes: number[] = [];

  for (let i = 0; i < clean.length; i += 4) {
    const c1 = BASE64_CHARS.indexOf(clean[i]);
    const c2 = BASE64_CHARS.indexOf(clean[i + 1]);
    const c3Char = clean[i + 2];
    const c4Char = clean[i + 3];
    const c3 = c3Char === '=' ? 0 : BASE64_CHARS.indexOf(c3Char);
    const c4 = c4Char === '=' ? 0 : BASE64_CHARS.indexOf(c4Char);

    if (c1 < 0 || c2 < 0 || (c3Char !== '=' && c3 < 0) || (c4Char !== '=' && c4 < 0)) {
      continue;
    }

    const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
    bytes.push((triplet >> 16) & 0xff);
    if (c3Char !== '=') {
      bytes.push((triplet >> 8) & 0xff);
    }
    if (c4Char !== '=') {
      bytes.push(triplet & 0xff);
    }
  }

  return new TextDecoder().decode(new Uint8Array(bytes));
}
