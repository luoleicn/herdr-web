import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { Device } from './devices.js';

export interface PasskeyVerifier {
  registrationOptions(p: { rpId: string; userName: string }): Promise<{ options: unknown; challenge: string }>;
  verifyRegistration(p: {
    response: unknown;
    challenge: string;
    origin: string;
    rpId: string;
  }): Promise<{ id: string; publicKey: string; counter: number; transports?: string[] } | null>;
  authenticationOptions(p: { rpId: string }): Promise<{ options: unknown; challenge: string }>;
  verifyAuthentication(p: {
    response: unknown;
    challenge: string;
    origin: string;
    rpId: string;
    device: Device;
  }): Promise<{ newCounter: number } | null>;
}

/** 基于 @simplewebauthn/server：可发现凭据（无用户名登录），强制用户验证（Face ID / 指纹）。 */
export function simpleWebAuthnVerifier(): PasskeyVerifier {
  return {
    async registrationOptions({ rpId, userName }) {
      const options = await generateRegistrationOptions({
        rpName: 'herdr-web',
        rpID: rpId,
        userName,
        userDisplayName: userName,
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      return { options, challenge: options.challenge };
    },
    async verifyRegistration({ response, challenge, origin, rpId }) {
      try {
        const r = await verifyRegistrationResponse({
          response: response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpId,
          requireUserVerification: true,
        });
        if (!r.verified || !r.registrationInfo) return null;
        const c = r.registrationInfo.credential;
        return {
          id: c.id,
          publicKey: Buffer.from(c.publicKey).toString('base64url'),
          counter: c.counter,
          transports: c.transports,
        };
      } catch {
        return null;
      }
    },
    async authenticationOptions({ rpId }) {
      const options = await generateAuthenticationOptions({ rpID: rpId, userVerification: 'required', allowCredentials: [] });
      return { options, challenge: options.challenge };
    },
    async verifyAuthentication({ response, challenge, origin, rpId, device }) {
      try {
        const r = await verifyAuthenticationResponse({
          response: response as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpId,
          requireUserVerification: true,
          credential: {
            id: device.id,
            publicKey: new Uint8Array(Buffer.from(device.publicKey, 'base64url')),
            counter: device.counter,
            transports: device.transports,
          },
        });
        return r.verified ? { newCounter: r.authenticationInfo.newCounter } : null;
      } catch {
        return null;
      }
    },
  };
}
