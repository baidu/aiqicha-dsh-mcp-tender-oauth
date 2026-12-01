import { createHash, randomBytes } from 'node:crypto';

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 生成 PKCE 校验串与对应的 S256 挑战值（RFC 7636）。 */
export function createPkcePair() {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge, method: 'S256' };
}

/** 随机 state，用于绑定回调与本次发起的授权。 */
export function createState() {
  return base64url(randomBytes(24));
}
