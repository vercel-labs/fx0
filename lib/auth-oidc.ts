import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
// @ts-expect-error Node strip-types tests require the source extension.
import { AuthError } from './accounts.ts'
// @ts-expect-error Node strip-types tests require the source extension.
import { equalSecret } from './auth-crypto.ts'

const vercelKeys = createRemoteJWKSet(new URL('https://vercel.com/.well-known/jwks'), { timeoutDuration: 10_000 })

export async function verifyVercelIdToken(token: string, params: { clientId: string; nonce: string }, keys: JWTVerifyGetKey = vercelKeys) {
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ['RS256'],
    issuer: 'https://vercel.com',
    audience: params.clientId,
    requiredClaims: ['sub', 'exp', 'nonce', 'email'],
  })
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 256 ||
      typeof payload.email !== 'string' || !payload.email ||
      typeof payload.nonce !== 'string' || !equalSecret(payload.nonce, params.nonce) ||
      (typeof payload.iat === 'number' && payload.iat > Math.floor(Date.now() / 1000))) {
    throw new AuthError(401, 'Invalid identity token')
  }
  return {
    userId: payload.sub,
    email: payload.email,
    name: typeof payload.name === 'string' ? payload.name :
      typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined,
    picture: typeof payload.picture === 'string' ? payload.picture : undefined,
  }
}
