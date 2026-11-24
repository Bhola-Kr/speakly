// Backend integration credentials and deployment configuration.

export const FIREBASE_PROJECT_ID = 'recent-chat-7fd34';
export const FIREBASE_DATABASE_URL =
  'https://recent-chat-7fd34-default-rtdb.firebaseio.com';

export const OUTBOUND_IP_URL = 'https://api.ipify.org?format=json';

export const MSG91_WIDGET_ID = '3668716f3732343639373333';
export const MSG91_AUTH_KEY = '556220AsRGad8ZeTT6a848e8fP1';

export const MSG91_WIDGET_API_URL = 'https://api.msg91.com/api/v5/widget';
export const MSG91_VERIFY_ACCESS_TOKEN_URL =
  'https://control.msg91.com/api/v5/widget/verifyAccessToken';

export const PAYU_MERCHANT_KEY = 'Rsdmix';
export const PAYU_MERCHANT_SALT = 'MLzzjEiz2FCsqQqj0SUqXJ2gVn7u0RLp';
export const PAYU_ENVIRONMENT = 'production';

export const PAYU_POST_SERVICE_URLS = {
  production: 'https://info.payu.in/merchant/postservice.php?form=2',
  test: 'https://test.payu.in/merchant/postservice.php?form=2',
};
export const PAYU_CALLBACK_URL =
  `https://us-central1-${FIREBASE_PROJECT_ID}.cloudfunctions.net/api/payu/callback`;

export const RAZORPAY_API_URL = 'https://api.razorpay.com/v1';
export const RAZORPAY_KEY_ID = 'rzp_live_TvMDKDtzbCyqkh';
export const RAZORPAY_KEY_SECRET = 'uRC4PD65JKygZ6gFdPQucd3h';
export const RAZORPAY_WEBHOOK_SECRET =
  'dc48bc67e925117c28d68cd5a799e3f4180f4410e5caa69a9007dd8a1298c06a';

export const LEGACY_AGORA_APP_ID = '7987e176f76542f4b8998d6e8e88f5db';
export const LEGACY_AGORA_APP_CERTIFICATE = '512a0adfd14344109af1c564a8e89efd';

const VERIFIED_AGORA_APP_ID = "7987e176f76542f4b8998d6e8e88f5db";
const VERIFIED_AGORA_APP_CERTIFICATE = "512a0adfd14344109af1c564a8e89efd";
const AGORA_RTC_WEBHOOK_SECRET = "T7DHw_w-N2";
const VERIFIED_CALLS_ENABLED = true;

export const getAgoraRtcWebhookSecret = () => AGORA_RTC_WEBHOOK_SECRET;

export const verifiedCallsEnabled = (): boolean => VERIFIED_CALLS_ENABLED;

export const getVerifiedAgoraConfig = () => verifiedCallsEnabled() ? {
  appId: VERIFIED_AGORA_APP_ID,
  certificate: VERIFIED_AGORA_APP_CERTIFICATE,
} : null;
