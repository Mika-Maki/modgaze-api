import { createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';

// Buffer.from accepts other alphabets and malformed padding. Accept only the
// canonical padded or unpadded base64url spelling of a Fernet key/envelope.
function decode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) throw Error();
  const bytes = Buffer.from(value, 'base64url');
  const canonical = bytes.toString('base64url');
  if (value !== canonical && value !== canonical.padEnd(Math.ceil(canonical.length / 4) * 4, '=')) throw Error();
  return bytes;
}

export function decryptFernetReply(token, key) {
  try {
    if (typeof key !== 'string' || (key.length !== 43 && key.length !== 44)) throw Error();
    const secret = decode(key), frame = decode(token);
    // version(1), timestamp(8), IV(16), AES blocks(16*n), HMAC-SHA256(32).
    if (secret.length !== 32 || frame.length < 73 || (frame.length - 57) % 16 || frame[0] !== 0x80) throw Error();
    const signed = frame.subarray(0, -32);
    const mac = createHmac('sha256', secret.subarray(0, 16)).update(signed).digest();
    if (!timingSafeEqual(mac, frame.subarray(-32))) throw Error();
    const cipher = createDecipheriv('aes-128-cbc', secret.subarray(16), frame.subarray(9, 25));
    const bytes = Buffer.concat([cipher.update(signed.subarray(25)), cipher.final()]);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw Error('Unable to decode upstream reply');
  }
}
