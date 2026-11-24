// Backend integration credentials and deployment configuration.

export const FIREBASE_PROJECT_ID = 'recent-chat-7fd34';
export const FIREBASE_DATABASE_URL =
  'https://recent-chat-7fd34-default-rtdb.firebaseio.com';

export const getFirebaseServiceAccount = () => require('../adminsdk.json');
export const getRuntimeProjectId = () => FIREBASE_PROJECT_ID;

export const MSG91_WIDGET_ID = '3668716f3732343639373333';
export const MSG91_AUTH_KEY = '556220AsRGad8ZeTT6a848e8fP1';

export const PAYU_MERCHANT_KEY = 'Rsdmix';
export const PAYU_MERCHANT_SALT = 'MLzzjEiz2FCsqQqj0SUqXJ2gVn7u0RLp';
export const PAYU_ENVIRONMENT = 'production';

export const RAZORPAY_KEY_ID = 'rzp_live_TvMDKDtzbCyqkh';
export const RAZORPAY_KEY_SECRET = 'uRC4PD65JKygZ6gFdPQucd3h';
export const RAZORPAY_WEBHOOK_SECRET =
  'dc48bc67e925117c28d68cd5a799e3f4180f4410e5caa69a9007dd8a1298c06a';

export const LEGACY_AGORA_APP_ID = 'f6bec5b940ea4b11af21f3b931f73536';
export const LEGACY_AGORA_APP_CERTIFICATE = 'a9aa916ebcc840ad920582398c5a9f64';

export const verifiedCallsEnabled = () => true; 

export const getVerifiedAgoraConfig = () => {
  const appId = "7987e176f76542f4b8998d6e8e88f5db"
  const certificate = "512a0adfd14344109af1c564a8e89efd";
  const webhookSecret = "C1Jp1_0_sA";
  return { appId, certificate, webhookSecret };
};
