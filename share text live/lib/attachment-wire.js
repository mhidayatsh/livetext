const MAGIC = Buffer.from('SLB1');
const MAX_HEADER = 8192;
const ENCRYPTED = /^[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]+={0,2}$/;
function packAttachment(payload) {
  const message = payload.message || payload;
  if (typeof message.text !== 'string' || !ENCRYPTED.test(message.text)) return null;
  const [iv, cipher] = message.text.split(':');
  const metadata = { ...message }; delete metadata.text;
  const envelope = payload.message ? { ...payload, message: metadata } : metadata;
  const header = Buffer.from(JSON.stringify(envelope));
  if (header.length > MAX_HEADER) return null;
  const prefix = Buffer.alloc(8); MAGIC.copy(prefix); prefix.writeUInt32BE(header.length, 4);
  return Buffer.concat([prefix, header, Buffer.from(iv, 'base64'), Buffer.from(cipher, 'base64')]);
}
function unpackAttachment(bytes) {
  if (bytes.length < 8 || !bytes.subarray(0, 4).equals(MAGIC)) return null;
  const length = bytes.readUInt32BE(4);
  if (length > MAX_HEADER || bytes.length < 8 + length + 12 + 16) throw new Error('Malformed attachment');
  const payload = JSON.parse(bytes.subarray(8, 8 + length).toString('utf8'));
  if (!payload || payload.type !== 'create' || payload.isFile !== true) throw new Error('Unsupported attachment operation');
  const start = 8 + length;
  payload.text = `${bytes.subarray(start, start + 12).toString('base64')}:${bytes.subarray(start + 12).toString('base64')}`;
  return payload;
}
module.exports = { packAttachment, unpackAttachment };
