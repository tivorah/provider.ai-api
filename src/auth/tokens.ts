import { SignJWT, jwtVerify } from "jose";

export interface TokenClaims { userId: string; organisationId: string; }

export class TokenService {
  private readonly key: Uint8Array;
  constructor(secret: string) { this.key = new TextEncoder().encode(secret); }
  async sign(claims: TokenClaims) { return new SignJWT({ organisationId: claims.organisationId }).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(claims.userId).setIssuedAt().setExpirationTime("8h").setIssuer("provider-ai").setAudience("provider-ai-web").sign(this.key); }
  async verify(token: string): Promise<TokenClaims> {
    const { payload } = await jwtVerify(token, this.key, { issuer: "provider-ai", audience: "provider-ai-web" });
    if (!payload.sub || typeof payload.organisationId !== "string") throw new Error("INVALID_TOKEN");
    return { userId: payload.sub, organisationId: payload.organisationId };
  }
}
