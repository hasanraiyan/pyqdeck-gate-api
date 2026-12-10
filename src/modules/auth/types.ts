export type ClientType = 'android' | 'desktop' | 'web';
export type ChallengePurpose = 'sign_in' | 'delete_account';

export interface AuthConfig {
  jwtSigningKeyPem: string;
  identityKeyBase64: string;
  jwtIssuer: string;
  jwtAudience: string;
  googleAndroidAudiences: string[];
  googleAndroidClientIds: string[];
  googleDesktopClientId?: string;
  googleDesktopClientSecret?: string;
  accessSeconds: number;
  refreshDays: number;
  challengeSeconds: number;
}

export interface DesktopCodeExchangeParams {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface GoogleIdentity {
  issuer: string;
  subject: string;
  nonce: string;
  email: string | null;
  displayName: string | null;
  pictureUrl: string | null;
}

export interface GoogleVerifier {
  verify(idToken: string, client: ClientType): Promise<GoogleIdentity>;
  exchangeDesktopCode?(params: DesktopCodeExchangeParams): Promise<string>;
}

export interface UserRecord {
  id: string;
  issuer: string;
  subject_digest: Buffer;
  email: string | null;
  display_name: string | null;
  picture_url: string | null;
  password_hash?: string | null;
  has_password?: boolean;
  status: 'active' | 'suspended' | 'deleted';
  created_at: Date;
  updated_at: Date;
}

export interface DeviceSessionRecord {
  id: string;
  user_id: string;
  client: ClientType;
  device_label: string | null;
  created_at: Date;
  last_activity_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

export interface Principal {
  user: UserRecord;
  session: DeviceSessionRecord;
}

export interface TokenPair {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresAt: Date;
}
