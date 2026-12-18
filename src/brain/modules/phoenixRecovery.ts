import { createHash, randomUUID } from 'node:crypto';
import type {
  AccountCategory,
  AccountRecoveryStatus,
  ApprovalRequest,
  BrainRuntime,
  BrainSubmodule,
  BulkAccountOperation,
  BulkAccountUpdateResult,
  IdentityDocReadiness,
  PhoenixAccountExportBundle,
  PhoenixEncryptedBackupFile,
  PhoenixEncryptedBackupImportResult,
  PhoenixExposureCheckResult,
  PhoenixPortfolioReadiness,
  PhoenixRecoveryOutput,
  PhoenixRecoveryOverview,
  PhoenixRetentionPolicy,
  ProviderRecoveryProfile,
  RecoveryCase,
  RecoveryHistoryEntry,
  RecoveryMethodKind,
  RecoveryScenario,
  RecoveryStepItem,
  RegisteredRecoveryAccount,
  SocEvent,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
  SupportRequestPacket,
} from '../types.ts';
import {
  decryptRecoveryPayload,
  detectPlaintextPasswordOrOtp,
  encryptRecoveryPayload,
  getRecoveryVaultKeyInfo,
  resolveEffectivePermissions,
  sanitizeRecoverySecretText,
  type EncryptedVaultEnvelope,
} from '../security.ts';
import { InMemoryRecoveryStore, type RecoveryStore } from '../stores/jsonStores.ts';
import type { CyberModule } from './cyber.ts';
import { detectSocialEngineeringPretexts } from './humanSocial.ts';

export const VALID_ACCOUNT_CATEGORIES = new Set<AccountCategory>([
  'email',
  'social_media',
  'banking',
  'business',
  'cloud',
  'gaming',
  'developer',
  'website',
  'genesis_brain',
]);

export const VALID_RECOVERY_SCENARIOS = new Set<RecoveryScenario>([
  'lost_password',
  'lost_phone',
  'changed_number',
  'lost_sim',
  'lost_authenticator',
  'lost_mfa_device',
  'missing_backup_codes',
  'stolen_or_compromised',
]);

export const VALID_RECOVERY_METHODS = new Set<RecoveryMethodKind>([
  'password_reset',
  'verified_email',
  'verified_phone',
  'passkey',
  'trusted_device',
  'backup_codes',
  'official_id_verification',
  'provider_support_appeal',
  'hardware_key',
  'admin_delegated_reset',
]);

export const VALID_ACCOUNT_STATUSES = new Set<AccountRecoveryStatus>([
  'healthy',
  'at_risk',
  'recovery_guided_in_progress',
  'compromised_containment',
  'provider_review_pending',
  'recovered_user_confirmed',
  'unrecoverable_without_provider',
]);

export const SECURITY_HEALTH_WARNING_THRESHOLD = 70;

export function computeAccountSecurityHealth(input: {
  mfaEnabled: boolean;
  passkeyConfigured: boolean;
  trustedDevicesCount: number;
}): {
  score: number;
  belowThreshold: boolean;
  threshold: number;
  breakdown: { mfaPoints: number; passkeyPoints: number; trustedDevicePoints: number };
} {
  const mfaPoints = input.mfaEnabled ? 40 : 0;
  const passkeyPoints = input.passkeyConfigured ? 30 : 0;
  const devices = Number.isFinite(input.trustedDevicesCount)
    ? Math.max(0, Math.round(input.trustedDevicesCount))
    : 0;
  const trustedDevicePoints = devices >= 2 ? 30 : devices === 1 ? 18 : 0;
  const score = mfaPoints + passkeyPoints + trustedDevicePoints;
  return {
    score,
    belowThreshold: score < SECURITY_HEALTH_WARNING_THRESHOLD,
    threshold: SECURITY_HEALTH_WARNING_THRESHOLD,
    breakdown: { mfaPoints, passkeyPoints, trustedDevicePoints },
  };
}

const GUIDANCE_ONLY_DISCLAIMER =
  'Phoenix Recovery provides official guided steps, readiness checks, and support-packet preparation only. The account provider or organization controls the final recovery decision; never share passwords, one-time codes (OTPs), or raw ID documents.';

export const OFFICIAL_PROVIDER_PROFILES: ProviderRecoveryProfile[] = [
  {
    id: 'google_account',
    providerName: 'Google / Gmail',
    category: 'email',
    officialRecoveryUrl: 'https://accounts.google.com/signin/recovery',
    officialSupportUrl: 'https://support.google.com/accounts/troubleshooter/2402620',
    compromisedAccountUrl: 'https://support.google.com/accounts/answer/6294825',
    supportedMethods: ['passkey', 'trusted_device', 'verified_phone', 'verified_email', 'backup_codes', 'hardware_key', 'password_reset'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: 'Instant automated prompts or 3-5 days automated security delay',
    officialGuidanceNotes: [
      'Attempt recovery from a previously signed-in device and familiar home/office network.',
      'If a prompt or passkey is available on another signed-in device, use it before SMS fallback.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'microsoft_account',
    providerName: 'Microsoft / Outlook',
    category: 'email',
    officialRecoveryUrl: 'https://account.live.com/acsr',
    officialSupportUrl: 'https://support.microsoft.com/en-us/account-billing/help-with-the-microsoft-account-recovery-form-b19c02d1-a782-dee6-93c3-dc8113b20c42',
    compromisedAccountUrl: 'https://support.microsoft.com/en-us/account-billing/how-to-recover-a-hacked-or-compromised-microsoft-account-24ca907d-bcdf-a44b-4656-47f2cd89c241',
    supportedMethods: ['password_reset', 'verified_email', 'verified_phone', 'passkey', 'trusted_device', 'backup_codes', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: 'Up to 24 hours for ACSR automated review; 30-day security info hold if replacing all MFA proofs',
    officialGuidanceNotes: [
      'Note that Microsoft enforces a 30-day security info replacement wait when no active 2FA channel remains.',
      'Provide prior subject lines and contacts on the official ACSR form only — never passwords or OTPs.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'apple_account',
    providerName: 'Apple Account (iCloud)',
    category: 'email',
    officialRecoveryUrl: 'https://iforgot.apple.com/',
    officialSupportUrl: 'https://support.apple.com/en-us/118574',
    compromisedAccountUrl: 'https://support.apple.com/en-us/102560',
    supportedMethods: ['trusted_device', 'passkey', 'verified_phone', 'verified_email', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: 'Minutes via trusted Apple device; days to weeks for official iforgot waiting period',
    officialGuidanceNotes: [
      'Check any trusted iPhone, iPad, or Mac before triggering automated account recovery waiting periods.',
      'Turn off any other device trying to sign in while Apple account recovery is pending.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'meta_social',
    providerName: 'Meta (Facebook / Instagram)',
    category: 'social_media',
    officialRecoveryUrl: 'https://www.facebook.com/login/identify',
    officialSupportUrl: 'https://www.instagram.com/hacked/',
    compromisedAccountUrl: 'https://www.facebook.com/hacked',
    supportedMethods: ['verified_email', 'verified_phone', 'trusted_device', 'backup_codes', 'official_id_verification', 'provider_support_appeal'],
    supportsPasskeys: false,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: true,
    estimatedReviewWindow: '1-7 business days when submitting official video selfie or ID verification directly in app',
    officialGuidanceNotes: [
      'Always initiate ID or video-selfie verification strictly inside the official Meta app or facebook.com/hacked.',
      'Secure the linked email account first so recovery links cannot be intercepted.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'x_social',
    providerName: 'X (Twitter)',
    category: 'social_media',
    officialRecoveryUrl: 'https://x.com/account/begin_password_reset',
    officialSupportUrl: 'https://help.x.com/en/forms/account-access',
    compromisedAccountUrl: 'https://help.x.com/en/safety-and-security/hacked-account',
    supportedMethods: ['verified_email', 'verified_phone', 'backup_codes', 'hardware_key', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: '2-10 business days for support appeal tickets',
    officialGuidanceNotes: [
      'Confirm access to the primary email registered on the account before filing an account-access appeal.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'linkedin_social',
    providerName: 'LinkedIn',
    category: 'social_media',
    officialRecoveryUrl: 'https://www.linkedin.com/uas/request-password-reset',
    officialSupportUrl: 'https://www.linkedin.com/help/linkedin/answer/a1339724',
    compromisedAccountUrl: 'https://www.linkedin.com/help/linkedin/answer/a1340402',
    supportedMethods: ['verified_email', 'verified_phone', 'passkey', 'official_id_verification', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: false,
    officialIdVerificationAvailable: true,
    estimatedReviewWindow: '2-5 business days for Persona/official ID verification review',
    officialGuidanceNotes: [
      'Use LinkedIn official verification flow when phone/authenticator access is lost.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'banking_institution',
    providerName: 'Banking & Financial Institution',
    category: 'banking',
    officialRecoveryUrl: 'https://www.usa.gov/identity-theft',
    officialSupportUrl: 'https://www.consumerfinance.gov/consumer-tools/fraud/',
    compromisedAccountUrl: 'https://www.identitytheft.gov/',
    supportedMethods: ['official_id_verification', 'verified_phone', 'trusted_device', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: false,
    officialIdVerificationAvailable: true,
    estimatedReviewWindow: 'Immediate fraud-desk freeze; 1-3 business days via official branch or verified bank hotline',
    officialGuidanceNotes: [
      'Call ONLY the official number printed on the back of your physical card or inside your official bank statement.',
      'If SIM swap or lost phone is suspected, lock carrier porting BEFORE banking SMS resets and alert the bank fraud desk.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'business_idp',
    providerName: 'Business Workspace / Corporate SSO (Okta / Entra / Workspace)',
    category: 'business',
    officialRecoveryUrl: 'https://support.google.com/a/answer/33561',
    officialSupportUrl: 'https://learn.microsoft.com/en-us/entra/identity/authentication/howto-mfa-getstarted',
    compromisedAccountUrl: 'https://support.google.com/a/answer/11487970',
    supportedMethods: ['admin_delegated_reset', 'hardware_key', 'passkey', 'trusted_device', 'backup_codes', 'official_id_verification'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: true,
    estimatedReviewWindow: 'Same-day via organization IT/Security Helpdesk verification',
    officialGuidanceNotes: [
      'Organizational accounts are governed by your corporate IT administrator — never attempt unapproved workarounds.',
      'For compromised corporate accounts, request immediate IdP session revocation and MFA re-enrollment through IT.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'github_developer',
    providerName: 'GitHub / Developer Platform',
    category: 'developer',
    officialRecoveryUrl: 'https://github.com/password_reset',
    officialSupportUrl: 'https://docs.github.com/en/authentication/securing-your-account-with-two-factor-authentication-2fa/recovering-your-account-if-you-lose-your-2fa-credentials',
    compromisedAccountUrl: 'https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-your-personal-account/recovering-your-account',
    supportedMethods: ['passkey', 'hardware_key', 'backup_codes', 'verified_email', 'trusted_device', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: 'Instant with recovery codes/SSH key/verified device; 3-7 business days via GitHub Support',
    officialGuidanceNotes: [
      'Check password managers, encrypted offline backups, and SSH-signed verified devices for GitHub recovery codes.',
      'If compromised, rotate PATs, SSH keys, OAuth apps, and deploy keys immediately after regaining access.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'aws_cloud',
    providerName: 'AWS / Cloud Infrastructure Console',
    category: 'cloud',
    officialRecoveryUrl: 'https://signin.aws.amazon.com/forgotpassword',
    officialSupportUrl: 'https://repost.aws/knowledge-center/mfa-lost-device',
    compromisedAccountUrl: 'https://repost.aws/knowledge-center/potential-account-compromise',
    supportedMethods: ['verified_email', 'verified_phone', 'hardware_key', 'passkey', 'admin_delegated_reset', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: true,
    estimatedReviewWindow: 'Hours to 3 business days via AWS Account Support verification',
    officialGuidanceNotes: [
      'Root account MFA recovery requires access to BOTH the root email and the registered verification phone number, or AWS Support notarized/callback verification.',
      'For IAM users, ask an AWS Organization / IAM Administrator to reset MFA rather than using root.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'gaming_platform',
    providerName: 'Gaming Platform (Steam / PlayStation / Discord)',
    category: 'gaming',
    officialRecoveryUrl: 'https://help.steampowered.com/en/wizard/HelpWithLogin',
    officialSupportUrl: 'https://support.discord.com/hc/en-us/articles/115004957531',
    compromisedAccountUrl: 'https://help.steampowered.com/en/wizard/HelpWithAccountStolen',
    supportedMethods: ['backup_codes', 'verified_email', 'verified_phone', 'official_id_verification', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: '1-5 business days with transaction receipts or CD key ownership proofs',
    officialGuidanceNotes: [
      'Gather historical purchase receipts, last-4 card digits (never full PAN/CVV), or original R-code / backup codes.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'website_registrar',
    providerName: 'Website / Domain Registrar & Hosting',
    category: 'website',
    officialRecoveryUrl: 'https://www.icann.org/resources/pages/domain-name-holders-contact-2012-02-25-en',
    officialSupportUrl: 'https://developers.cloudflare.com/fundamentals/account/account-security/2fa/',
    compromisedAccountUrl: 'https://www.icann.org/resources/pages/unauthorized-transfer-2012-02-25-en',
    supportedMethods: ['backup_codes', 'verified_email', 'hardware_key', 'official_id_verification', 'provider_support_appeal'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: true,
    estimatedReviewWindow: '2-7 business days via registrar TXT-record / corporate document verification',
    officialGuidanceNotes: [
      'Registrar recovery often allows proving domain ownership via an official support-issued DNS TXT record or business registration documents.',
      'Enable Registrar Lock immediately after recovery to block unauthorized domain transfers.',
    ],
    providerControlsDecision: true,
  },
  {
    id: 'genesis_brain_local',
    providerName: 'GENESIS BRAIN Host Operator Account',
    category: 'genesis_brain',
    officialRecoveryUrl: 'https://localhost:3000/#recovery',
    officialSupportUrl: 'https://localhost:3000/#docs',
    compromisedAccountUrl: 'https://localhost:3000/#recovery',
    supportedMethods: ['admin_delegated_reset', 'passkey', 'hardware_key', 'backup_codes'],
    supportsPasskeys: true,
    supportsHardwareKeys: true,
    officialIdVerificationAvailable: false,
    estimatedReviewWindow: 'Immediate once verified by host RBAC admin and ApprovalManager gate',
    officialGuidanceNotes: [
      'GENESIS BRAIN operator roles and permissions are governed by host RBAC and ApprovalManager.',
      'Consequential recovery actions require explicit admin approval and are recorded in the AuditLogger.',
    ],
    providerControlsDecision: true,
  },
];

const DEFAULT_IDENTITY_READINESS: IdentityDocReadiness = {
  governmentIdReady: false,
  proofOfBillingOrOwnershipReady: false,
  deviceOwnershipEvidenceReady: false,
  domainDnsControlReady: false,
  redactionNotice:
    'Readiness flags only. Never upload or store government ID numbers, photos, or secret documents in plaintext.',
};

export function maskIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'unspecified';
  if (trimmed.includes('@')) {
    const [local, domain] = trimmed.split('@');
    const safeLocal = local.length <= 2 ? `${local[0] ?? '*'}*` : `${local.slice(0, 2)}***${local.slice(-1)}`;
    return `${safeLocal}@${domain}`;
  }
  if (/^\+?\d[\d\s-]{5,}$/.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    return `***-***-${digits.slice(-4)}`;
  }
  if (trimmed.length <= 4) return `${trimmed[0] ?? '*'}***`;
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}

export function detectAccountCategory(text: string, explicit?: AccountCategory): AccountCategory {
  if (explicit && VALID_ACCOUNT_CATEGORIES.has(explicit)) return explicit;
  const lower = text.toLowerCase();
  if (/\b(genesis\s*brain|host\s*operator|cortexis)\b/.test(lower)) return 'genesis_brain';
  if (/\b(gmail|outlook|icloud|protonmail|yahoo|email\s*account|mail\s*account|inbox)\b/.test(lower)) return 'email';
  if (/\b(bank|banking|chase|wellsfargo|citibank|financial|credit\s*union|brokerage|paypal|venmo)\b/.test(lower)) return 'banking';
  if (/\b(aws|azure|gcp|google\s*cloud|digitalocean|cloud\s*console)\b/.test(lower)) return 'cloud';
  if (/\b(github|gitlab|npm|pypi|developer\s*account|bitbucket)\b/.test(lower)) return 'developer';
  if (/\b(instagram|facebook|meta|twitter|x\.com|tiktok|linkedin|snapchat|social\s*media)\b/.test(lower)) return 'social_media';
  if (/\b(steam|playstation|psn|xbox|nintendo|discord|riot|epic\s*games|gaming)\b/.test(lower)) return 'gaming';
  if (/\b(domain|registrar|cloudflare|godaddy|namecheap|wordpress|website\s*account|dns)\b/.test(lower)) return 'website';
  if (/\b(okta|entra|workspace|corporate|sso|business\s*account|slack|shopify|stripe)\b/.test(lower)) return 'business';
  return 'email';
}

export function detectRecoveryScenario(text: string, explicit?: RecoveryScenario): RecoveryScenario {
  if (explicit && VALID_RECOVERY_SCENARIOS.has(explicit)) return explicit;
  const lower = text.toLowerCase();
  if (/\b(stolen|compromised|hacked|hijacked|takeover|unauthorized\s+login|suspicious\s+login|attacker|breached)\b/.test(lower)) {
    return 'stolen_or_compromised';
  }
  if (/\b(lost\s+sim|sim\s+swap|sim\s+card|e?sim\s+lost)\b/.test(lower)) return 'lost_sim';
  if (/\b(changed\s+(?:my\s+)?(?:phone\s+)?number|new\s+phone\s+number|old\s+number|no\s+longer\s+have\s+(?:my\s+)?number)\b/.test(lower)) {
    return 'changed_number';
  }
  if (/\b(lost\s+(?:my\s+)?authenticator|totp|google\s+authenticator|authy|microsoft\s+authenticator|2fa\s+app)\b/.test(lower)) {
    return 'lost_authenticator';
  }
  if (/\b(lost\s+(?:my\s+)?(?:mfa|2fa|security\s*key|yubikey|hardware\s*key|token)\s*(?:device)?)\b/.test(lower)) {
    return 'lost_mfa_device';
  }
  if (/\b(missing\s+backup\s+codes?|lost\s+backup\s+codes?|no\s+recovery\s+codes?)\b/.test(lower)) {
    return 'missing_backup_codes';
  }
  if (/\b(lost\s+(?:my\s+)?phone|stolen\s+phone|broken\s+phone|phone\s+lost)\b/.test(lower)) {
    return 'lost_phone';
  }
  return 'lost_password';
}

export function resolveProviderProfile(category: AccountCategory, hint?: string): ProviderRecoveryProfile {
  const lower = (hint ?? '').toLowerCase();
  if (lower) {
    const matched = OFFICIAL_PROVIDER_PROFILES.find(
      (p) =>
        p.id === lower ||
        p.providerName.toLowerCase().includes(lower) ||
        lower.includes(p.id.split('_')[0])
    );
    if (matched) return matched;
  }
  return (
    OFFICIAL_PROVIDER_PROFILES.find((p) => p.category === category) ??
    OFFICIAL_PROVIDER_PROFILES[0]
  );
}

function buildScenarioSteps(input: {
  category: AccountCategory;
  scenario: RecoveryScenario;
  provider: ProviderRecoveryProfile;
  availableMethods: RecoveryMethodKind[];
}): RecoveryStepItem[] {
  const steps: RecoveryStepItem[] = [];
  let order = 1;
  const push = (
    phase: RecoveryStepItem['phase'],
    title: string,
    instruction: string,
    methodUsed?: RecoveryMethodKind,
    officialUrl?: string
  ) => {
    steps.push({
      id: `step_${order}_${randomUUID().slice(0, 6)}`,
      order,
      phase,
      title,
      instruction,
      methodUsed,
      officialUrl,
      requiresUserConfirmation: true,
      completed: false,
    });
    order += 1;
  };

  if (input.scenario === 'stolen_or_compromised') {
    push(
      'containment',
      'Secure Primary & Linked Email Account First',
      'Before resetting downstream accounts, verify your primary recovery email account is under your sole control, check forwarding/filter rules, and revoke unknown email sessions.',
      'verified_email',
      OFFICIAL_PROVIDER_PROFILES[0].compromisedAccountUrl
    );
    push(
      'containment',
      'Revoke All Suspicious Sessions via Official Controls',
      `Open ${input.provider.providerName}'s official security portal and sign out all active sessions, linked OAuth apps, and unknown devices.`,
      undefined,
      input.provider.compromisedAccountUrl
    );
    push(
      'official_reset',
      'Rotate Credentials & Purge Attacker Recovery Channels',
      `Use ${input.provider.providerName}'s official compromised-account workflow to set a unique high-entropy passphrase in your password manager and remove any attacker-added phone numbers or emails.`,
      'password_reset',
      input.provider.officialRecoveryUrl
    );
    push(
      'mfa_hardening',
      'Restore Hardware-Backed MFA / Passkeys & Contact Security Team',
      `Re-enroll a phishing-resistant passkey or hardware key, regenerate offline backup codes, and notify ${input.provider.providerName}'s official security desk if unauthorized transactions or data access occurred.`,
      input.provider.supportsPasskeys ? 'passkey' : 'hardware_key',
      input.provider.officialSupportUrl
    );
    return steps;
  }

  if (input.scenario === 'lost_sim' || input.scenario === 'changed_number' || input.scenario === 'lost_phone') {
    push(
      'channel_check',
      'Check Non-SMS Recovery Methods First (Passkey, Trusted Device, Backup Codes)',
      `Before waiting on carrier SIM replacement, check whether ${input.availableMethods.filter((m) => m !== 'verified_phone').join(', ') || 'passkeys, trusted devices, or backup codes'} remain accessible.`,
      input.availableMethods.includes('passkey') ? 'passkey' : 'trusted_device',
      input.provider.officialRecoveryUrl
    );
    if (input.scenario === 'lost_sim' || input.scenario === 'lost_phone') {
      push(
        'containment',
        'Suspend Lost SIM & Enable Carrier Port-Out Lock',
        'Contact your mobile carrier via official customer channels to suspend the lost SIM, block unauthorized number porting (SIM-swap defense), and issue an eSIM/physical replacement.',
        'verified_phone'
      );
    }
    push(
      'official_reset',
      'Initiate Official Provider Recovery & Remove Old Number',
      `Follow ${input.provider.providerName}'s official recovery workflow to swap out the lost/old phone number. Expect mandatory security review delays where enforced by the provider.`,
      'provider_support_appeal',
      input.provider.officialRecoveryUrl
    );
  } else if (
    input.scenario === 'lost_authenticator' ||
    input.scenario === 'lost_mfa_device' ||
    input.scenario === 'missing_backup_codes'
  ) {
    push(
      'channel_check',
      'Locate Remaining Second-Factor Fallbacks',
      'Search password managers, encrypted cloud keychains, secondary trusted browsers/devices, or printed offline vaults for backup recovery codes or secondary passkeys.',
      'backup_codes',
      input.provider.officialRecoveryUrl
    );
    push(
      'official_reset',
      input.category === 'business' || input.category === 'genesis_brain'
        ? 'Request Admin-Delegated MFA Reset Through Official Helpdesk'
        : `Submit Official ${input.provider.providerName} 2FA Recovery Request`,
      input.category === 'business' || input.category === 'genesis_brain'
        ? 'Verify your identity out-of-band with an authorized organization/host administrator to re-enroll MFA.'
        : `Use ${input.provider.providerName}'s official recovery portal (${input.provider.officialRecoveryUrl}). Do not use third-party "recovery services".`,
      input.category === 'business' || input.category === 'genesis_brain'
        ? 'admin_delegated_reset'
        : 'provider_support_appeal',
      input.provider.officialSupportUrl
    );
  } else {
    push(
      'channel_check',
      'Verify Sign-In Session via Passkey, Trusted Device, or Verified Email',
      `Attempt official sign-in or reset from a trusted device/familiar network on ${input.provider.providerName}.`,
      input.availableMethods.includes('passkey') ? 'passkey' : 'verified_email',
      input.provider.officialRecoveryUrl
    );
    push(
      'official_reset',
      `Complete Official ${input.provider.providerName} Password Reset`,
      'Use the official password reset link and store the new unique passphrase in a reputable password manager (never store plaintext passwords in notes or AI chats).',
      'password_reset',
      input.provider.officialRecoveryUrl
    );
  }

  if (input.provider.officialIdVerificationAvailable) {
    push(
      'identity_verification',
      'Prepare Official Identity / Ownership Verification (Direct Upload Only)',
      `If automated recovery fails, submit verification documents ONLY inside ${input.provider.providerName}'s official portal (${input.provider.officialSupportUrl}). Never send raw ID numbers or photos into chat.`,
      'official_id_verification',
      input.provider.officialSupportUrl
    );
  }

  push(
    'mfa_hardening',
    'Harden Account Post-Recovery (Passkeys + Offline Backup Codes)',
    'Once you personally confirm regained access, register at least two independent MFA factors (e.g., passkey/hardware key + authenticator) and store single-use backup codes offline.',
    'passkey',
    input.provider.officialSupportUrl
  );

  return steps;
}

function buildSupportRequestPacket(input: {
  accountLabel: string;
  maskedIdentifier: string;
  category: AccountCategory;
  scenario: RecoveryScenario;
  provider: ProviderRecoveryProfile;
  availableMethods: RecoveryMethodKind[];
}): SupportRequestPacket {
  const scenarioTitle = input.scenario.replace(/_/g, ' ');
  return {
    providerName: input.provider.providerName,
    officialSupportUrl: input.provider.officialSupportUrl,
    subject: `Account Recovery & Ownership Verification Request (${scenarioTitle}) — ${input.maskedIdentifier}`,
    draftBody: [
      `Hello ${input.provider.providerName} Account Security / Support Team,`,
      '',
      `I am requesting official account recovery assistance for my ${input.category.replace(/_/g, ' ')} account (${input.accountLabel} / ${input.maskedIdentifier}).`,
      `Recovery scenario: ${scenarioTitle}.`,
      `Remaining accessible channels: ${input.availableMethods.join(', ') || 'none — requesting official identity verification review'}.`,
      '',
      input.scenario === 'stolen_or_compromised'
        ? 'I suspect unauthorized access and request immediate review of active sessions, security logs, and recovery contact changes.'
        : 'I have lost access to my primary authentication factor and am prepared to complete your official verification workflow.',
      '',
      'Please direct me to your official encrypted verification link or support ticket process. I have omitted passwords, OTP codes, and raw ID numbers from this message.',
    ].join('\n'),
    checklistOfNonSecretEvidence: [
      'Approximate account creation month/year and familiar login city/ISP',
      'Prior billing invoice IDs or order timestamps (never full card numbers or CVV)',
      input.category === 'website'
        ? 'Ability to publish a support-provided DNS TXT verification record on the domain'
        : 'Trusted device hardware model and OS version previously used to sign in',
      input.category === 'banking'
        ? 'Official branch/hotline identity confirmation using the number on your physical card'
        : 'Readiness to complete in-portal official ID/ownership review if offered by the provider',
    ],
    prohibitedItemsReminder:
      'SECURITY RULE: Never include current/old passwords, 2FA/OTP verification codes, private recovery keys, or unencrypted government ID numbers in support drafts.',
  };
}

function buildCompromisedPlaybook(provider: ProviderRecoveryProfile): NonNullable<RecoveryCase['compromisedPlaybook']> {
  return {
    securePrimaryEmailFirst: [
      'Lock down your primary recovery email first: check mailbox forwarding rules, POP/IMAP grants, and delegated inbox access.',
      'Confirm no attacker-owned recovery email or phone number was added to the primary email account.',
    ],
    revokeSessionsGuidance: [
      `Visit ${provider.compromisedAccountUrl} and choose "Sign out of all devices / active sessions".`,
      'Revoke unfamiliar OAuth/third-party app tokens, API personal access tokens, and browser sync sessions.',
    ],
    credentialAndMfaReset: [
      'Generate a brand-new unique 16+ character passphrase via a password manager — never reuse passwords across accounts.',
      'Re-enroll MFA using a passkey, FIDO2 hardware key, or fresh authenticator seed; invalidate and regenerate old backup codes.',
    ],
    officialSecurityTeamContacts: [
      `Official compromised-account portal: ${provider.compromisedAccountUrl}`,
      `Official provider support: ${provider.officialSupportUrl}`,
      'For financial impact or identity theft, also contact your bank fraud desk via the card-back phone number and file at https://www.identitytheft.gov/ (US) or national CERT.',
    ],
  };
}

function escapeCsvCell(value: string): string {
  const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

function computeProtectionRecommendations(accounts: RegisteredRecoveryAccount[]): string[] {
  const activeAccounts = accounts.filter((a) => !a.archived);
  const recs: string[] = [];
  const noMfa = activeAccounts.filter((a) => !a.mfaEnabled);
  if (noMfa.length > 0) {
    recs.push(`Enable multi-factor authentication on ${noMfa.length} registered account(s): ${noMfa.map((a) => a.label).join(', ')}.`);
  }
  const noBackupCodes = activeAccounts.filter((a) => !a.backupCodesStoredOffline);
  if (noBackupCodes.length > 0) {
    recs.push(`Generate and store offline backup recovery codes for ${noBackupCodes.length} account(s) to prevent single-device lockout.`);
  }
  const smsOnlyRisk = activeAccounts.filter(
    (a) => a.configuredMethods.includes('verified_phone') && !a.passkeyConfigured && !a.configuredMethods.includes('hardware_key')
  );
  if (smsOnlyRisk.length > 0) {
    recs.push(`Upgrade ${smsOnlyRisk.length} SMS-dependent account(s) to phishing-resistant passkeys or hardware security keys and add a carrier SIM-port lock.`);
  }
  if (recs.length === 0) {
    recs.push('All active registered accounts have MFA and fallback protection configured; schedule a quarterly passkey & backup-code drill.');
    recs.push('Keep a primary recovery email isolated with hardware-key/passkey protection since downstream account resets depend on it.');
  }
  return recs;
}

/**
 * Engine 15 — GENESIS PHOENIX RECOVERY ENGINE:
 * Universal Account Recovery & Digital Identity Protection subsystem integrated
 * with Cyber Fortress X, Human Behavior & Social Intelligence, Reasoning, Oracle, Decision,
 * Verification, Memory, and RBAC/Approval governance.
 */
export class PhoenixRecoveryModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'phoenix_recovery';
  readonly name = 'Phoenix Recovery';
  readonly description =
    'Universal account recovery workflows, digital identity protection, encrypted recovery vault, compromise containment, and provider support prep.';
  readonly version = '1.0.0';
  enabled = true;

  private readonly store: RecoveryStore;
  private accounts: RegisteredRecoveryAccount[];
  private cases: RecoveryCase[];
  private history: RecoveryHistoryEntry[];
  private retentionPolicy: PhoenixRetentionPolicy;
  private runtime?: BrainRuntime;
  private analysesExecuted = 0;

  constructor(options: { store?: RecoveryStore } = {}) {
    this.store = options.store ?? new InMemoryRecoveryStore();
    this.accounts = this.store.listAccounts();
    this.cases = this.store.listCases();
    this.history = this.store.listHistory();
    this.retentionPolicy = this.store.getRetentionPolicy();
  }

  init(runtime: BrainRuntime): void {
    this.runtime = runtime;
  }

  private appendHistory(entry: Omit<RecoveryHistoryEntry, 'id' | 'createdAt'>): RecoveryHistoryEntry {
    const full: RecoveryHistoryEntry = {
      id: `rh_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      ...entry,
    };
    this.history.unshift(full);
    if (this.history.length > 200) {
      this.history.length = 200;
    }
    this.store.saveHistory(this.history);
    return full;
  }

  private assertCleanMetadataInput(fields: Array<string | undefined>, contextLabel: string): string[] {
    const combined = fields.filter(Boolean).join('\n');
    const detection = detectPlaintextPasswordOrOtp(combined);
    if (detection.hasPasswordPattern || detection.hasOtpPattern) {
      this.runtime?.logAudit({
        event: 'phoenix_recovery:secret_rejected',
        actor: 'phoenix_recovery',
        role: 'developer',
        detail: `Rejected plaintext password or OTP in ${contextLabel}: ${detection.reasons.join(' ')}`,
        severity: 'security',
      });
      throw new Error(
        `Security policy violation in ${contextLabel}: ${detection.reasons.join(' ')} Never submit plaintext passwords or OTP codes.`
      );
    }
    const sanitized = sanitizeRecoverySecretText(combined);
    return sanitized.redactedFlags;
  }

  listProviders(): ProviderRecoveryProfile[] {
    return OFFICIAL_PROVIDER_PROFILES.map((p) => ({ ...p }));
  }

  registerAccount(input: {
    label: string;
    category: AccountCategory;
    providerId?: string;
    providerName?: string;
    identifier: string;
    linkedPrimaryEmailLabel?: string;
    configuredMethods: RecoveryMethodKind[];
    mfaEnabled?: boolean;
    passkeyConfigured?: boolean;
    backupCodesStoredOffline?: boolean;
    trustedDevicesCount?: number;
    identityDocReadiness?: Partial<IdentityDocReadiness>;
    notes?: string;
    actor?: string;
    permissionsGranted?: Set<string>;
  }): RegisteredRecoveryAccount {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to register account recovery profiles.');
    }

    const label = input.label.trim();
    if (!label || label.length > 120) {
      throw new Error('Account "label" must be 1..120 characters.');
    }
    if (!VALID_ACCOUNT_CATEGORIES.has(input.category)) {
      throw new Error(`Unsupported account category "${String(input.category)}".`);
    }

    this.assertCleanMetadataInput(
      [label, input.identifier, input.linkedPrimaryEmailLabel, input.notes],
      'registerAccount'
    );

    const provider = resolveProviderProfile(input.category, input.providerId ?? input.providerName ?? label);
    const methods = Array.from(
      new Set(input.configuredMethods.filter((m) => VALID_RECOVERY_METHODS.has(m)))
    );

    const warnings: string[] = [];
    const mfaEnabled = Boolean(input.mfaEnabled ?? methods.some((m) => m !== 'password_reset' && m !== 'verified_email'));
    const passkeyConfigured = Boolean(input.passkeyConfigured || methods.includes('passkey'));
    const backupCodesStoredOffline = Boolean(input.backupCodesStoredOffline || methods.includes('backup_codes'));

    if (!mfaEnabled) {
      warnings.push('No multi-factor authentication recorded; single-credential compromise risk is elevated.');
    }
    if (!backupCodesStoredOffline) {
      warnings.push('No offline backup recovery codes recorded; device loss could require provider appeal.');
    }
    if (methods.includes('verified_phone') && !passkeyConfigured && !methods.includes('hardware_key')) {
      warnings.push('SMS/phone recovery only without passkey or hardware key is vulnerable to SIM-swap attacks.');
    }

    const trustedDevicesCount = Math.max(
      0,
      Math.min(50, Math.round(input.trustedDevicesCount ?? (methods.includes('trusted_device') ? 1 : 0)))
    );
    const health = computeAccountSecurityHealth({
      mfaEnabled,
      passkeyConfigured,
      trustedDevicesCount,
    });

    const now = new Date().toISOString();
    const status: AccountRecoveryStatus = warnings.length >= 2 ? 'at_risk' : 'healthy';

    const account: RegisteredRecoveryAccount = {
      id: `acc_${randomUUID().slice(0, 8)}`,
      label,
      category: input.category,
      providerId: provider.id,
      providerName: input.providerName?.trim() || provider.providerName,
      maskedIdentifier: maskIdentifier(input.identifier),
      linkedPrimaryEmailLabel: input.linkedPrimaryEmailLabel?.trim() || undefined,
      status,
      configuredMethods: methods,
      mfaEnabled,
      passkeyConfigured,
      backupCodesStoredOffline,
      trustedDevicesCount,
      securityHealthScore: health.score,
      lastSecurityReviewAt: now,
      securityWarnings: warnings,
      identityDocReadiness: {
        governmentIdReady: Boolean(input.identityDocReadiness?.governmentIdReady),
        proofOfBillingOrOwnershipReady: Boolean(input.identityDocReadiness?.proofOfBillingOrOwnershipReady),
        deviceOwnershipEvidenceReady: Boolean(input.identityDocReadiness?.deviceOwnershipEvidenceReady),
        domainDnsControlReady: Boolean(input.identityDocReadiness?.domainDnsControlReady),
        redactionNotice: DEFAULT_IDENTITY_READINESS.redactionNotice,
      },
      notes: input.notes ? sanitizeRecoverySecretText(input.notes.trim()).sanitized : undefined,
      createdAt: now,
      updatedAt: now,
    };

    this.accounts.unshift(account);
    if (this.accounts.length > 200) this.accounts.length = 200;
    this.store.saveAccounts(this.accounts);

    this.appendHistory({
      accountId: account.id,
      actor: input.actor ?? 'operator',
      action: 'account_registered',
      summary: `Registered encrypted recovery profile for "${account.label}" (${account.category} / ${account.providerName}).`,
      statusAfter: account.status,
    });

    this.runtime?.logAudit({
      event: 'phoenix_recovery:account_registered',
      actor: input.actor ?? 'operator',
      role: 'developer',
      detail: `Registered recovery profile ${account.id} (${account.category}) with encrypted-at-rest metadata.`,
      severity: 'info',
    });

    return account;
  }

  deleteAccount(accountId: string, actor = 'operator', permissionsGranted?: Set<string>): boolean {
    if (
      permissionsGranted &&
      !permissionsGranted.has('*') &&
      !permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to delete recovery profiles.');
    }
    const target = this.accounts.find((a) => a.id === accountId);
    if (!target) return false;
    this.accounts = this.accounts.filter((a) => a.id !== accountId);
    this.store.saveAccounts(this.accounts);
    this.appendHistory({
      accountId,
      actor,
      action: 'account_removed',
      summary: `Deleted recovery profile for "${target.label}".`,
      statusAfter: 'healthy',
    });
    return true;
  }

  restoreAccountSnapshots(snapshots: RegisteredRecoveryAccount[]): number {
    if (!Array.isArray(snapshots) || snapshots.length === 0) return 0;
    const existingIds = new Set(this.accounts.map((a) => a.id));
    let restored = 0;

    for (const snap of snapshots) {
      if (!snap || typeof snap.id !== 'string' || typeof snap.label !== 'string') continue;
      if (existingIds.has(snap.id)) continue;
      if (!VALID_ACCOUNT_CATEGORIES.has(snap.category)) continue;

      try {
        this.assertCleanMetadataInput(
          [snap.label, snap.maskedIdentifier, snap.linkedPrimaryEmailLabel, snap.notes],
          'restoreAccountSnapshots'
        );
      } catch {
        continue;
      }

      const now = new Date().toISOString();
      const trustedDevicesCount = Math.max(0, Math.min(50, Math.round(snap.trustedDevicesCount ?? 0)));
      const restoredAccount: RegisteredRecoveryAccount = {
        ...snap,
        id: snap.id.trim(),
        label: sanitizeRecoverySecretText(snap.label.trim()).sanitized,
        maskedIdentifier: sanitizeRecoverySecretText(String(snap.maskedIdentifier || 'redacted')).sanitized,
        linkedPrimaryEmailLabel: snap.linkedPrimaryEmailLabel
          ? sanitizeRecoverySecretText(snap.linkedPrimaryEmailLabel).sanitized
          : undefined,
        status: VALID_ACCOUNT_STATUSES.has(snap.status) ? snap.status : 'healthy',
        configuredMethods: Array.isArray(snap.configuredMethods)
          ? snap.configuredMethods.filter((m) => VALID_RECOVERY_METHODS.has(m))
          : [],
        trustedDevicesCount,
        securityHealthScore:
          typeof snap.securityHealthScore === 'number'
            ? snap.securityHealthScore
            : computeAccountSecurityHealth({
                mfaEnabled: Boolean(snap.mfaEnabled),
                passkeyConfigured: Boolean(snap.passkeyConfigured),
                trustedDevicesCount,
              }).score,
        notes: snap.notes ? sanitizeRecoverySecretText(snap.notes).sanitized : undefined,
        createdAt: snap.createdAt || now,
        updatedAt: snap.updatedAt || now,
      };

      this.accounts.push(restoredAccount);
      existingIds.add(restoredAccount.id);
      restored += 1;
      if (this.accounts.length >= 200) break;
    }

    if (restored > 0) {
      this.store.saveAccounts(this.accounts);
      this.appendHistory({
        actor: 'host',
        action: 'accounts_restored',
        summary: `Restored ${restored} encrypted recovery account profile(s) from backup bundle.`,
        statusAfter: 'healthy',
      });
    }

    return restored;
  }

  bulkUpdateAccounts(input: {
    accountIds: string[];
    operation: BulkAccountOperation;
    status?: AccountRecoveryStatus;
    actor?: string;
    permissionsGranted?: Set<string>;
  }): BulkAccountUpdateResult {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to perform bulk account updates.');
    }

    const uniqueIds = Array.from(
      new Set(input.accountIds.map((id) => id.trim()).filter(Boolean))
    ).slice(0, 200);
    if (uniqueIds.length === 0) {
      throw new Error('At least one valid account ID must be selected for bulk action.');
    }

    if (input.operation === 'update_status') {
      if (!input.status || !VALID_ACCOUNT_STATUSES.has(input.status)) {
        throw new Error('A valid recovery status is required for bulk status updates.');
      }
    } else if (input.operation !== 'archive' && input.operation !== 'unarchive') {
      throw new Error(`Unsupported bulk account operation "${String(input.operation)}".`);
    }

    const targetSet = new Set(uniqueIds);
    const now = new Date().toISOString();
    const updatedAccounts: RegisteredRecoveryAccount[] = [];
    const updatedIdsSet = new Set<string>();

    this.accounts = this.accounts.map((acc) => {
      if (!targetSet.has(acc.id)) return acc;
      updatedIdsSet.add(acc.id);
      let next: RegisteredRecoveryAccount;
      if (input.operation === 'update_status') {
        next = {
          ...acc,
          status: input.status!,
          lastSecurityReviewAt: now,
          updatedAt: now,
        };
      } else if (input.operation === 'archive') {
        next = {
          ...acc,
          archived: true,
          archivedAt: now,
          updatedAt: now,
        };
      } else {
        next = {
          ...acc,
          archived: false,
          archivedAt: undefined,
          updatedAt: now,
        };
      }
      updatedAccounts.push(next);
      return next;
    });

    const updatedIds = uniqueIds.filter((id) => updatedIdsSet.has(id));
    const missingIds = uniqueIds.filter((id) => !updatedIdsSet.has(id));

    if (updatedIds.length > 0) {
      this.store.saveAccounts(this.accounts);
      const actor = input.actor ?? 'operator';
      const actionLabel =
        input.operation === 'update_status'
          ? `bulk_status_updated`
          : input.operation === 'archive'
            ? 'accounts_archived'
            : 'accounts_unarchived';
      const summary =
        input.operation === 'update_status'
          ? `Bulk updated status to "${input.status}" across ${updatedIds.length} account(s).`
          : input.operation === 'archive'
            ? `Archived ${updatedIds.length} recovery account profile(s).`
            : `Restored ${updatedIds.length} archived recovery account profile(s).`;

      this.appendHistory({
        actor,
        action: actionLabel,
        summary,
        statusAfter: updatedAccounts[0]?.status ?? 'healthy',
      });

      this.runtime?.logAudit({
        event: `phoenix_recovery:${actionLabel}`,
        actor,
        role: 'developer',
        detail: `${summary} IDs: ${updatedIds.join(', ')}`,
        severity: input.status === 'compromised_containment' ? 'warning' : 'info',
      });
    }

    return {
      operation: input.operation,
      updatedCount: updatedIds.length,
      updatedIds,
      missingIds,
      accounts: updatedAccounts,
    };
  }

  exportAccountsBundle(input: {
    accountIds: string[];
    format?: 'json' | 'csv';
    actor?: string;
    permissionsGranted?: Set<string>;
  }): PhoenixAccountExportBundle {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:read')
    ) {
      throw new Error('Permission "recovery:read" required to export recovery readiness metadata.');
    }

    const uniqueIds = Array.from(
      new Set(input.accountIds.map((id) => id.trim()).filter(Boolean))
    ).slice(0, 200);
    if (uniqueIds.length === 0) {
      throw new Error('Select at least one account to export.');
    }

    const targetSet = new Set(uniqueIds);
    const matched = this.accounts.filter((acc) => targetSet.has(acc.id));
    if (matched.length === 0) {
      throw new Error('No matching registered accounts found for export.');
    }

    const format: 'json' | 'csv' = input.format === 'csv' ? 'csv' : 'json';
    const exportedAt = new Date().toISOString();
    const dateStamp = exportedAt.slice(0, 10);

    const sanitizedRows = matched.map((acc) => ({
      id: acc.id,
      label: acc.label,
      category: acc.category,
      providerId: acc.providerId,
      providerName: acc.providerName,
      maskedIdentifier: acc.maskedIdentifier,
      linkedPrimaryEmailLabel: acc.linkedPrimaryEmailLabel ?? '',
      status: acc.status,
      archived: Boolean(acc.archived),
      archivedAt: acc.archivedAt ?? '',
      configuredMethods: acc.configuredMethods,
      mfaEnabled: acc.mfaEnabled,
      passkeyConfigured: acc.passkeyConfigured,
      backupCodesStoredOffline: acc.backupCodesStoredOffline,
      trustedDevicesCount: acc.trustedDevicesCount,
      securityHealthScore:
        acc.securityHealthScore ??
        computeAccountSecurityHealth({
          mfaEnabled: acc.mfaEnabled,
          passkeyConfigured: acc.passkeyConfigured,
          trustedDevicesCount: acc.trustedDevicesCount,
        }).score,
      securityWarnings: acc.securityWarnings,
      identityDocReadiness: acc.identityDocReadiness,
      notes: acc.notes ? sanitizeRecoverySecretText(acc.notes).sanitized : '',
      lastSecurityReviewAt: acc.lastSecurityReviewAt ?? '',
      createdAt: acc.createdAt,
      updatedAt: acc.updatedAt,
    }));

    let content: string;
    let mimeType: string;
    let filename: string;

    if (format === 'csv') {
      const headers = [
        'id',
        'label',
        'category',
        'providerId',
        'providerName',
        'maskedIdentifier',
        'linkedPrimaryEmailLabel',
        'status',
        'archived',
        'archivedAt',
        'configuredMethods',
        'mfaEnabled',
        'passkeyConfigured',
        'backupCodesStoredOffline',
        'trustedDevicesCount',
        'securityHealthScore',
        'securityWarnings',
        'notes',
        'updatedAt',
      ];
      const csvLines = [
        headers.join(','),
        ...sanitizedRows.map((row) =>
          [
            row.id,
            row.label,
            row.category,
            row.providerId,
            row.providerName,
            row.maskedIdentifier,
            row.linkedPrimaryEmailLabel,
            row.status,
            String(row.archived),
            row.archivedAt,
            row.configuredMethods.join('; '),
            String(row.mfaEnabled),
            String(row.passkeyConfigured),
            String(row.backupCodesStoredOffline),
            String(row.trustedDevicesCount),
            String(row.securityHealthScore),
            row.securityWarnings.join('; '),
            row.notes,
            row.updatedAt,
          ]
            .map((cell) => escapeCsvCell(cell))
            .join(',')
        ),
      ];
      content = csvLines.join('\n');
      mimeType = 'text/csv;charset=utf-8';
      filename = `phoenix-recovery-accounts-${dateStamp}.csv`;
    } else {
      content = JSON.stringify(
        {
          exportedAt,
          engine: 'phoenix_recovery',
          redactedMetadataOnly: true,
          plaintextPasswordsIncluded: false,
          count: sanitizedRows.length,
          accounts: sanitizedRows,
        },
        null,
        2
      );
      mimeType = 'application/json;charset=utf-8';
      filename = `phoenix-recovery-accounts-${dateStamp}.json`;
    }

    const actor = input.actor ?? 'operator';
    this.appendHistory({
      actor,
      action: 'accounts_exported',
      summary: `Exported sanitized readiness metadata (${format.toUpperCase()}) for ${sanitizedRows.length} account(s).`,
      statusAfter: matched[0]?.status ?? 'healthy',
    });

    this.runtime?.logAudit({
      event: 'phoenix_recovery:accounts_exported',
      actor,
      role: 'developer',
      detail: `Exported ${sanitizedRows.length} redacted recovery account profile(s) as ${format.toUpperCase()}.`,
      severity: 'info',
    });

    return {
      exportedAt,
      count: sanitizedRows.length,
      format,
      filename,
      mimeType,
      content,
      redactedMetadataOnly: true,
      plaintextPasswordsIncluded: false,
    };
  }

  exportEncryptedBackup(input: {
    accountIds?: string[];
    actor?: string;
    permissionsGranted?: Set<string>;
  } = {}): {
    backup: PhoenixEncryptedBackupFile;
    filename: string;
    mimeType: string;
    accountCount: number;
  } {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:read')
    ) {
      throw new Error('Permission "recovery:read" required to export encrypted recovery backups.');
    }

    const filterIds = Array.isArray(input.accountIds)
      ? Array.from(new Set(input.accountIds.map((id) => id.trim()).filter(Boolean))).slice(0, 200)
      : [];
    const targetAccounts =
      filterIds.length > 0
        ? this.accounts.filter((acc) => filterIds.includes(acc.id))
        : [...this.accounts];

    if (targetAccounts.length === 0) {
      throw new Error('No registered recovery accounts available to export.');
    }

    const exportedAt = new Date().toISOString();
    const dateStamp = exportedAt.slice(0, 10);
    const { key, keySource } = getRecoveryVaultKeyInfo();

    const sanitizedAccounts: RegisteredRecoveryAccount[] = targetAccounts.map((acc) => {
      const trustedDevicesCount = Math.max(0, Math.min(50, Math.round(acc.trustedDevicesCount ?? 0)));
      const score =
        typeof acc.securityHealthScore === 'number' && Number.isFinite(acc.securityHealthScore)
          ? Math.max(0, Math.min(100, Math.round(acc.securityHealthScore)))
          : computeAccountSecurityHealth({
              mfaEnabled: Boolean(acc.mfaEnabled),
              passkeyConfigured: Boolean(acc.passkeyConfigured),
              trustedDevicesCount,
            }).score;

      return {
        id: acc.id,
        label: sanitizeRecoverySecretText(acc.label).sanitized,
        category: acc.category,
        providerId: acc.providerId,
        providerName: acc.providerName,
        maskedIdentifier: sanitizeRecoverySecretText(acc.maskedIdentifier).sanitized,
        linkedPrimaryEmailLabel: acc.linkedPrimaryEmailLabel
          ? sanitizeRecoverySecretText(acc.linkedPrimaryEmailLabel).sanitized
          : undefined,
        status: acc.status,
        archived: Boolean(acc.archived),
        archivedAt: acc.archivedAt,
        configuredMethods: [...acc.configuredMethods],
        mfaEnabled: Boolean(acc.mfaEnabled),
        passkeyConfigured: Boolean(acc.passkeyConfigured),
        backupCodesStoredOffline: Boolean(acc.backupCodesStoredOffline),
        trustedDevicesCount,
        securityHealthScore: score,
        lastSecurityReviewAt: acc.lastSecurityReviewAt,
        securityWarnings: [...acc.securityWarnings],
        identityDocReadiness: { ...acc.identityDocReadiness },
        notes: acc.notes ? sanitizeRecoverySecretText(acc.notes).sanitized : undefined,
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
      };
    });

    const checksumSha256 = createHash('sha256')
      .update(
        JSON.stringify({
          schema: 'phoenix_encrypted_backup_v1',
          exportedAt,
          accounts: sanitizedAccounts,
        }),
        'utf-8'
      )
      .digest('hex');

    const envelope = encryptRecoveryPayload(
      {
        schema: 'phoenix_encrypted_backup_v1',
        exportedAt,
        checksumSha256,
        accounts: sanitizedAccounts,
      },
      key
    );

    const backup: PhoenixEncryptedBackupFile = {
      schema: 'phoenix_encrypted_backup_v1',
      engine: 'phoenix_recovery',
      exportedAt,
      accountCount: sanitizedAccounts.length,
      keySource,
      encryptedAtRest: true,
      algorithm: 'aes-256-gcm',
      redactedMetadataOnly: true,
      plaintextPasswordsIncluded: false,
      envelope,
    };

    const actor = input.actor ?? 'operator';
    this.appendHistory({
      actor,
      action: 'encrypted_backup_exported',
      summary: `Exported AES-256-GCM encrypted backup for ${sanitizedAccounts.length} account(s) (${keySource}).`,
      statusAfter: sanitizedAccounts[0]?.status ?? 'healthy',
    });

    this.runtime?.logAudit({
      event: 'phoenix_recovery:encrypted_backup_exported',
      actor,
      role: 'developer',
      detail: `Exported AES-256-GCM encrypted recovery backup for ${sanitizedAccounts.length} account(s) using ${keySource}.`,
      severity: 'info',
    });

    return {
      backup,
      filename: `phoenix-encrypted-backup-${dateStamp}.json`,
      mimeType: 'application/json;charset=utf-8',
      accountCount: sanitizedAccounts.length,
    };
  }

  importEncryptedBackup(input: {
    backup: unknown;
    mode?: 'merge' | 'replace';
    actor?: string;
    permissionsGranted?: Set<string>;
  }): PhoenixEncryptedBackupImportResult {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to import encrypted recovery backups.');
    }

    const mode: 'merge' | 'replace' = input.mode === 'replace' ? 'replace' : 'merge';
    const rawBackup = input.backup as Partial<PhoenixEncryptedBackupFile> | null | undefined;
    if (!rawBackup || typeof rawBackup !== 'object') {
      throw new Error('Invalid encrypted backup file: expected a JSON backup object.');
    }
    if (rawBackup.schema !== 'phoenix_encrypted_backup_v1') {
      throw new Error('Unsupported backup schema: expected "phoenix_encrypted_backup_v1".');
    }

    const env = rawBackup.envelope as Partial<EncryptedVaultEnvelope> | undefined;
    if (
      !env ||
      typeof env !== 'object' ||
      env.version !== 1 ||
      env.alg !== 'aes-256-gcm' ||
      typeof env.iv !== 'string' ||
      typeof env.tag !== 'string' ||
      typeof env.ciphertext !== 'string' ||
      !env.iv ||
      !env.tag ||
      !env.ciphertext
    ) {
      throw new Error('Malformed encrypted vault envelope inside backup file.');
    }

    if (env.ciphertext.length > 2_000_000) {
      throw new Error('Encrypted backup ciphertext exceeds maximum allowed size (2 MB).');
    }

    const ivBuf = Buffer.from(env.iv, 'base64');
    const tagBuf = Buffer.from(env.tag, 'base64');
    if (ivBuf.length !== 12 || tagBuf.length !== 16) {
      throw new Error('Invalid AES-256-GCM IV or authentication tag length in backup envelope.');
    }

    const { key, keySource } = getRecoveryVaultKeyInfo();
    let decrypted: {
      schema?: string;
      exportedAt?: string;
      checksumSha256?: string;
      accounts?: unknown[];
    };
    try {
      decrypted = decryptRecoveryPayload(env as EncryptedVaultEnvelope, key);
    } catch {
      throw new Error(
        'Unable to decrypt backup: verify the file matches the active PHOENIX_VAULT_KEY and has not been modified.'
      );
    }

    if (
      !decrypted ||
      typeof decrypted !== 'object' ||
      decrypted.schema !== 'phoenix_encrypted_backup_v1' ||
      !Array.isArray(decrypted.accounts)
    ) {
      throw new Error('Decrypted backup payload is invalid or missing the accounts array.');
    }

    if (typeof decrypted.checksumSha256 === 'string') {
      const expectedChecksum = createHash('sha256')
        .update(
          JSON.stringify({
            schema: 'phoenix_encrypted_backup_v1',
            exportedAt: decrypted.exportedAt,
            accounts: decrypted.accounts,
          }),
          'utf-8'
        )
        .digest('hex');
      if (expectedChecksum !== decrypted.checksumSha256) {
        throw new Error('Encrypted backup failed SHA-256 integrity verification.');
      }
    }

    const now = new Date().toISOString();
    const validatedAccounts: RegisteredRecoveryAccount[] = [];
    let rejectedCount = 0;

    for (const rawItem of decrypted.accounts.slice(0, 200)) {
      if (!rawItem || typeof rawItem !== 'object') {
        rejectedCount += 1;
        continue;
      }
      const snap = rawItem as Partial<RegisteredRecoveryAccount>;
      if (
        typeof snap.id !== 'string' ||
        !snap.id.trim() ||
        typeof snap.label !== 'string' ||
        !snap.label.trim() ||
        !snap.category ||
        !VALID_ACCOUNT_CATEGORIES.has(snap.category)
      ) {
        rejectedCount += 1;
        continue;
      }

      try {
        this.assertCleanMetadataInput(
          [snap.label, snap.maskedIdentifier, snap.linkedPrimaryEmailLabel, snap.notes],
          'importEncryptedBackup'
        );
      } catch {
        rejectedCount += 1;
        continue;
      }

      const providerProfile = resolveProviderProfile(snap.category, snap.providerId);
      const trustedDevicesCount = Math.max(
        0,
        Math.min(50, Math.round(typeof snap.trustedDevicesCount === 'number' ? snap.trustedDevicesCount : 0))
      );
      const mfaEnabled = Boolean(snap.mfaEnabled);
      const passkeyConfigured = Boolean(snap.passkeyConfigured);
      const backupCodesStoredOffline = Boolean(snap.backupCodesStoredOffline);
      const configuredMethods = Array.isArray(snap.configuredMethods)
        ? snap.configuredMethods.filter((m): m is RecoveryMethodKind => VALID_RECOVERY_METHODS.has(m))
        : [];
      const health = computeAccountSecurityHealth({
        mfaEnabled,
        passkeyConfigured,
        trustedDevicesCount,
      });

      const docRaw = snap.identityDocReadiness;
      validatedAccounts.push({
        id: snap.id.trim().slice(0, 80),
        label: sanitizeRecoverySecretText(snap.label.trim().slice(0, 120)).sanitized,
        category: snap.category,
        providerId:
          typeof snap.providerId === 'string' && snap.providerId.trim()
            ? snap.providerId.trim().slice(0, 80)
            : providerProfile.id,
        providerName:
          typeof snap.providerName === 'string' && snap.providerName.trim()
            ? snap.providerName.trim().slice(0, 120)
            : providerProfile.providerName,
        maskedIdentifier: sanitizeRecoverySecretText(
          String(snap.maskedIdentifier || 'redacted').slice(0, 160)
        ).sanitized,
        linkedPrimaryEmailLabel:
          typeof snap.linkedPrimaryEmailLabel === 'string' && snap.linkedPrimaryEmailLabel.trim()
            ? sanitizeRecoverySecretText(snap.linkedPrimaryEmailLabel.trim().slice(0, 120)).sanitized
            : undefined,
        status: snap.status && VALID_ACCOUNT_STATUSES.has(snap.status) ? snap.status : 'healthy',
        archived: Boolean(snap.archived),
        archivedAt: Boolean(snap.archived) ? snap.archivedAt || now : undefined,
        configuredMethods,
        mfaEnabled,
        passkeyConfigured,
        backupCodesStoredOffline,
        trustedDevicesCount,
        securityHealthScore: health.score,
        lastSecurityReviewAt: snap.lastSecurityReviewAt,
        securityWarnings: Array.isArray(snap.securityWarnings)
          ? snap.securityWarnings
              .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
              .slice(0, 12)
          : [],
        identityDocReadiness: {
          governmentIdReady: Boolean(docRaw?.governmentIdReady),
          proofOfBillingOrOwnershipReady: Boolean(docRaw?.proofOfBillingOrOwnershipReady),
          deviceOwnershipEvidenceReady: Boolean(docRaw?.deviceOwnershipEvidenceReady),
          domainDnsControlReady: Boolean(docRaw?.domainDnsControlReady),
          redactionNotice:
            'Readiness flags only — raw government ID numbers, photos, or documents are never stored.',
        },
        notes:
          typeof snap.notes === 'string' && snap.notes.trim()
            ? sanitizeRecoverySecretText(snap.notes.trim().slice(0, 1000)).sanitized
            : undefined,
        createdAt: typeof snap.createdAt === 'string' && snap.createdAt ? snap.createdAt : now,
        updatedAt: typeof snap.updatedAt === 'string' && snap.updatedAt ? snap.updatedAt : now,
      });
    }

    let importedCount = 0;
    let skippedExistingCount = 0;

    if (mode === 'replace') {
      const seenIds = new Set<string>();
      const nextAccounts: RegisteredRecoveryAccount[] = [];
      for (const acc of validatedAccounts) {
        if (seenIds.has(acc.id)) continue;
        seenIds.add(acc.id);
        nextAccounts.push(acc);
        importedCount += 1;
        if (nextAccounts.length >= 200) break;
      }
      this.accounts = nextAccounts;
      this.store.saveAccounts(this.accounts);
    } else {
      const existingIds = new Set(this.accounts.map((a) => a.id));
      for (const acc of validatedAccounts) {
        if (existingIds.has(acc.id)) {
          skippedExistingCount += 1;
          continue;
        }
        if (this.accounts.length >= 200) break;
        this.accounts.push(acc);
        existingIds.add(acc.id);
        importedCount += 1;
      }
      if (importedCount > 0) {
        this.store.saveAccounts(this.accounts);
      }
    }

    const actor = input.actor ?? 'operator';
    this.appendHistory({
      actor,
      action: 'encrypted_backup_imported',
      summary: `Imported ${importedCount} account(s) from encrypted backup (${mode} mode; ${skippedExistingCount} skipped, ${rejectedCount} rejected).`,
      statusAfter: this.accounts[0]?.status ?? 'healthy',
    });

    this.runtime?.logAudit({
      event: 'phoenix_recovery:encrypted_backup_imported',
      actor,
      role: 'developer',
      detail: `Imported ${importedCount} account(s) via AES-256-GCM vault backup (${mode} mode, ${keySource}).`,
      severity: 'info',
    });

    return {
      importedCount,
      skippedExistingCount,
      rejectedCount,
      totalAccounts: this.accounts.length,
      mode,
      keySource,
      importedAt: now,
      sourceExportedAt: typeof decrypted.exportedAt === 'string' ? decrypted.exportedAt : undefined,
    };
  }

  startRecoveryCase(input: {
    accountId?: string;
    accountLabel?: string;
    category?: AccountCategory;
    providerId?: string;
    scenario: RecoveryScenario;
    notes?: string;
    actor?: string;
    permissionsGranted?: Set<string>;
  }): RecoveryCase {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to start a recovery workflow.');
    }
    if (!VALID_RECOVERY_SCENARIOS.has(input.scenario)) {
      throw new Error(`Unsupported recovery scenario "${String(input.scenario)}".`);
    }

    this.assertCleanMetadataInput([input.accountLabel, input.notes], 'startRecoveryCase');

    const account = input.accountId ? this.accounts.find((a) => a.id === input.accountId) : undefined;
    const category = account?.category ?? input.category ?? detectAccountCategory(input.accountLabel ?? '');
    const provider = resolveProviderProfile(category, input.providerId ?? account?.providerId ?? input.accountLabel);
    const label = account?.label ?? input.accountLabel?.trim() ?? `${provider.providerName} Account`;

    const baseMethods: RecoveryMethodKind[] = account?.configuredMethods.length
      ? [...account.configuredMethods]
      : [...provider.supportedMethods];

    const blockedByScenario = new Set<RecoveryMethodKind>();
    if (input.scenario === 'lost_password') blockedByScenario.add('password_reset');
    if (input.scenario === 'lost_phone' || input.scenario === 'lost_sim' || input.scenario === 'changed_number') {
      blockedByScenario.add('verified_phone');
    }
    if (input.scenario === 'lost_authenticator' || input.scenario === 'lost_mfa_device') {
      blockedByScenario.add('trusted_device');
    }
    if (input.scenario === 'missing_backup_codes') {
      blockedByScenario.add('backup_codes');
    }

    const availableMethods = baseMethods.filter((m) => !blockedByScenario.has(m));
    const unavailableMethods = Array.from(blockedByScenario);

    const remainingRecoveryPaths = availableMethods.map((m) => {
      switch (m) {
        case 'passkey':
          return 'Sign in with a synced/roaming Passkey on another device.';
        case 'hardware_key':
          return 'Authenticate using your backup FIDO2 hardware security key.';
        case 'trusted_device':
          return 'Approve sign-in prompt from an existing trusted device.';
        case 'backup_codes':
          return 'Redeem one single-use offline backup code on the official sign-in screen.';
        case 'verified_email':
          return `Receive official reset link at your verified email${account?.linkedPrimaryEmailLabel ? ` (${account.linkedPrimaryEmailLabel})` : ''}.`;
        case 'verified_phone':
          return 'Verify via SMS/voice call ONLY after verifying SIM ownership and carrier port lock.';
        case 'admin_delegated_reset':
          return 'Request admin-delegated reset / MFA re-enrollment after identity verification.';
        case 'official_id_verification':
          return `Complete ${provider.providerName}'s official ID/ownership verification inside their portal.`;
        case 'provider_support_appeal':
          return `Submit prepared ownership evidence via ${provider.providerName} official support (${provider.officialSupportUrl}).`;
        default:
          return 'Use standard official password reset link.';
      }
    });

    if (remainingRecoveryPaths.length === 0) {
      remainingRecoveryPaths.push(
        `No automated local recovery factors remain; escalate only through ${provider.providerName}'s official support/ID review (${provider.officialSupportUrl}).`
      );
    }

    const steps = buildScenarioSteps({
      category,
      scenario: input.scenario,
      provider,
      availableMethods,
    });

    const supportPacket = buildSupportRequestPacket({
      accountLabel: label,
      maskedIdentifier: account?.maskedIdentifier ?? 'user-account',
      category,
      scenario: input.scenario,
      provider,
      availableMethods,
    });

    const securityWarnings: string[] = [
      ...(account?.securityWarnings ?? []),
      ...(input.scenario === 'stolen_or_compromised'
        ? ['Compromised account priority: secure associated primary email and revoke unknown sessions before resetting downstream MFA.']
        : []),
      ...(input.scenario === 'lost_sim' || input.scenario === 'changed_number'
        ? ['Never rely on SMS recovery alone if carrier port-out protection is disabled.']
        : []),
      ...(availableMethods.length === 0
        ? ['No automated factor remains available; provider controls final ownership review outcome.']
        : []),
    ];

    const antiPretextWarnings = [
      'Beware fake "recovery support" DMs, search ads, or callers asking for your password, OTP codes, or remote-desktop access.',
      'Only follow links on the official provider domain; verify SSL domain spelling carefully.',
    ];

    const status: AccountRecoveryStatus =
      input.scenario === 'stolen_or_compromised'
        ? 'compromised_containment'
        : availableMethods.length === 0
          ? 'unrecoverable_without_provider'
          : 'recovery_guided_in_progress';

    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.retentionPolicy.caseRetentionDays * 86_400_000).toISOString();

    const recoveryCase: RecoveryCase = {
      id: `rc_${randomUUID().slice(0, 8)}`,
      accountId: account?.id,
      accountLabel: label,
      category,
      providerId: provider.id,
      providerName: provider.providerName,
      scenario: input.scenario,
      status,
      guidanceOnlyDisclaimer: GUIDANCE_ONLY_DISCLAIMER,
      providerControlsDecision: true,
      recoveryConfirmedByUser: false,
      availableMethods,
      unavailableMethods,
      remainingRecoveryPaths,
      steps,
      supportPacket,
      compromisedPlaybook:
        input.scenario === 'stolen_or_compromised' ? buildCompromisedPlaybook(provider) : undefined,
      identityDocReadiness: account?.identityDocReadiness ?? { ...DEFAULT_IDENTITY_READINESS },
      securityWarnings,
      antiPretextWarnings,
      protectionRecommendations: computeProtectionRecommendations(this.accounts),
      estimatedResolutionHorizon: provider.estimatedReviewWindow,
      expiresAt,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    this.cases.unshift(recoveryCase);
    if (this.cases.length > 150) this.cases.length = 150;
    this.store.saveCases(this.cases);

    if (account) {
      account.status = status;
      account.updatedAt = now.toISOString();
      this.store.saveAccounts(this.accounts);
    }

    this.appendHistory({
      caseId: recoveryCase.id,
      accountId: account?.id,
      actor: input.actor ?? 'operator',
      action: 'recovery_case_started',
      summary: `Started ${input.scenario} guided workflow for "${label}" (${provider.providerName}).`,
      statusAfter: status,
    });

    return recoveryCase;
  }

  updateStepCompletion(input: {
    caseId: string;
    stepId: string;
    completed: boolean;
    actor?: string;
    permissionsGranted?: Set<string>;
  }): RecoveryCase | null {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to update recovery step progress.');
    }

    const target = this.cases.find((c) => c.id === input.caseId);
    if (!target) return null;
    const step = target.steps.find((s) => s.id === input.stepId);
    if (!step) return null;

    step.completed = input.completed;
    step.completedAt = input.completed ? new Date().toISOString() : undefined;
    target.updatedAt = new Date().toISOString();

    const allCompleted = target.steps.every((s) => s.completed);
    if (allCompleted && !target.recoveryConfirmedByUser) {
      target.status = 'provider_review_pending';
    }
    this.store.saveCases(this.cases);

    this.appendHistory({
      caseId: target.id,
      accountId: target.accountId,
      actor: input.actor ?? 'operator',
      action: input.completed ? 'step_completed' : 'step_reopened',
      summary: `${input.completed ? 'Completed' : 'Reopened'} step "${step.title}" on case ${target.id}.`,
      statusAfter: target.status,
    });

    return target;
  }

  confirmCaseOutcome(input: {
    caseId: string;
    confirmedRecovered: boolean;
    providerReviewPending?: boolean;
    actor?: string;
    permissionsGranted?: Set<string>;
  }): RecoveryCase | null {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:write')
    ) {
      throw new Error('Permission "recovery:write" required to confirm recovery outcome.');
    }

    const target = this.cases.find((c) => c.id === input.caseId);
    if (!target) return null;

    target.recoveryConfirmedByUser = input.confirmedRecovered;
    target.confirmedAt = input.confirmedRecovered ? new Date().toISOString() : undefined;
    target.status = input.confirmedRecovered
      ? 'recovered_user_confirmed'
      : input.providerReviewPending
        ? 'provider_review_pending'
        : 'recovery_guided_in_progress';
    target.updatedAt = new Date().toISOString();
    this.store.saveCases(this.cases);

    if (target.accountId) {
      const acc = this.accounts.find((a) => a.id === target.accountId);
      if (acc) {
        acc.status = input.confirmedRecovered ? 'healthy' : target.status;
        acc.updatedAt = target.updatedAt;
        this.store.saveAccounts(this.accounts);
      }
    }

    this.appendHistory({
      caseId: target.id,
      accountId: target.accountId,
      actor: input.actor ?? 'operator',
      action: input.confirmedRecovered ? 'recovery_confirmed_by_user' : 'provider_review_status_updated',
      summary: input.confirmedRecovered
        ? `User confirmed provider restored access for "${target.accountLabel}".`
        : `Updated case ${target.id} status to ${target.status}.`,
      statusAfter: target.status,
    });

    return target;
  }

  requestAccountActionApproval(input: {
    caseId: string;
    actionKind: 'export_support_packet' | 'compromise_lockdown_alert' | 'purge_expired_cases' | 'idp_session_revoke_request';
    actor: string;
    role?: 'viewer' | 'operator' | 'developer' | 'admin';
    permissionsGranted?: Set<string>;
    taskId?: string;
  }): ApprovalRequest {
    const perms = input.permissionsGranted ?? resolveEffectivePermissions(input.role ?? 'developer');
    if (!perms.has('*') && !perms.has('recovery:write') && !perms.has('recovery:action')) {
      throw new Error('Permission "recovery:write" or "recovery:action" required to stage recovery actions.');
    }
    const targetCase = this.cases.find((c) => c.id === input.caseId);
    if (!targetCase) {
      throw new Error(`Recovery case "${input.caseId}" not found.`);
    }
    if (!this.runtime) {
      throw new Error('Phoenix Recovery runtime is not initialized for approvals.');
    }

    const req = this.runtime.requestActionApproval({
      taskId: input.taskId ?? targetCase.id,
      toolName: `phoenix_${input.actionKind}`,
      args: {
        caseId: targetCase.id,
        accountLabel: targetCase.accountLabel,
        providerId: targetCase.providerId,
        actionKind: input.actionKind,
      },
      reason: `Explicit human approval required before executing "${input.actionKind}" for "${targetCase.accountLabel}".`,
      requestedBy: input.actor,
    });

    this.runtime.logAudit({
      event: 'phoenix_recovery:action_approval_requested',
      actor: input.actor,
      role: input.role ?? 'developer',
      taskId: targetCase.id,
      detail: `Staged approval ${req.id} for ${input.actionKind} on case ${targetCase.id}.`,
      severity: 'warning',
    });

    return req;
  }

  applyRetentionPolicy(input: {
    caseRetentionDays?: number;
    historyRetentionDays?: number;
    actor?: string;
    permissionsGranted?: Set<string>;
  }): { removedCases: number; policy: PhoenixRetentionPolicy } {
    if (
      input.permissionsGranted &&
      !input.permissionsGranted.has('*') &&
      !input.permissionsGranted.has('recovery:action') &&
      !input.permissionsGranted.has('approval:grant')
    ) {
      throw new Error('Permission "recovery:action" required to mutate retention policy or purge history.');
    }
    if (typeof input.caseRetentionDays === 'number' && Number.isFinite(input.caseRetentionDays)) {
      this.retentionPolicy.caseRetentionDays = Math.min(365, Math.max(1, Math.round(input.caseRetentionDays)));
    }
    if (typeof input.historyRetentionDays === 'number' && Number.isFinite(input.historyRetentionDays)) {
      this.retentionPolicy.historyRetentionDays = Math.min(730, Math.max(1, Math.round(input.historyRetentionDays)));
    }
    this.store.saveRetentionPolicy(this.retentionPolicy);
    const removedCases = this.store.pruneExpiredCases();
    this.cases = this.store.listCases();
    this.history = this.store.listHistory();
    this.retentionPolicy = this.store.getRetentionPolicy();

    this.runtime?.logAudit({
      event: 'phoenix_recovery:retention_applied',
      actor: input.actor ?? 'admin',
      role: 'admin',
      detail: `Applied retention policy (cases=${this.retentionPolicy.caseRetentionDays}d, removed=${removedCases}).`,
      severity: 'info',
    });

    return { removedCases, policy: this.retentionPolicy };
  }

  checkAccountExposure(input: {
    accountLabel: string;
    category?: AccountCategory;
    notes?: string;
    socEvents?: SocEvent[];
  }): PhoenixExposureCheckResult {
    this.assertCleanMetadataInput([input.accountLabel, input.notes], 'checkAccountExposure');

    const category = input.category ?? detectAccountCategory(input.accountLabel);
    const cyberMod = this.runtime?.getModule<CyberModule>('cyber');
    const socAlerts =
      cyberMod && input.socEvents && input.socEvents.length > 0
        ? cyberMod.runAssessment({
            target: input.accountLabel,
            socEvents: input.socEvents,
            persistReport: false,
          }).socAlerts
        : [];

    const suspiciousLoginSignals = socAlerts.map((a) => `[${a.severity.toUpperCase()}] ${a.title}: ${a.summary}`);
    const socialPretextWarnings = input.notes ? detectSocialEngineeringPretexts(input.notes) : [];

    return {
      checkedAt: new Date().toISOString(),
      accountLabel: input.accountLabel,
      category,
      suspiciousLoginSignals,
      cyberSocAlertsMatched: socAlerts.length,
      socialPretextWarnings,
      breachFeedStatus: 'adapter_required',
      breachFeedNote:
        'External credential breach feeds (e.g. HIBP Enterprise / IdP Risk Feed) require an authorized host adapter; GENESIS never scraps or tests live passwords.',
      recommendedContainment:
        socAlerts.length > 0 || socialPretextWarnings.length > 0
          ? [
              'Secure primary recovery email first and inspect inbox forwarding rules.',
              'Revoke active sessions and OAuth grants via official provider security controls.',
              'Rotate credentials and re-enroll passkey / hardware-key MFA.',
            ]
          : [
              'Verify active sessions inside the provider security dashboard directly.',
              'Confirm MFA backup codes and passkeys are current.',
            ],
    };
  }

  private computePortfolioReadiness(): PhoenixPortfolioReadiness {
    const active = this.accounts.filter((a) => !a.archived);
    const archivedAccounts = this.accounts.length - active.length;
    const activeAccounts = active.length;

    if (activeAccounts === 0) {
      return {
        activeAccounts: 0,
        archivedAccounts,
        atRiskAccounts: 0,
        mfaCoveragePct: 0,
        passkeyCoveragePct: 0,
        offlineBackupCoveragePct: 0,
        overallReadinessScore: 0,
      };
    }

    const atRiskAccounts = active.filter(
      (a) =>
        a.status === 'at_risk' ||
        a.status === 'compromised_containment' ||
        a.status === 'unrecoverable_without_provider'
    ).length;

    const mfaCount = active.filter((a) => a.mfaEnabled).length;
    const passkeyCount = active.filter(
      (a) => a.passkeyConfigured || a.configuredMethods.includes('hardware_key')
    ).length;
    const offlineCount = active.filter((a) => a.backupCodesStoredOffline).length;

    const mfaCoveragePct = Math.round((mfaCount / activeAccounts) * 100);
    const passkeyCoveragePct = Math.round((passkeyCount / activeAccounts) * 100);
    const offlineBackupCoveragePct = Math.round((offlineCount / activeAccounts) * 100);

    const rawScore =
      mfaCoveragePct * 0.4 +
      passkeyCoveragePct * 0.3 +
      offlineBackupCoveragePct * 0.3 -
      (atRiskAccounts / activeAccounts) * 20;

    return {
      activeAccounts,
      archivedAccounts,
      atRiskAccounts,
      mfaCoveragePct,
      passkeyCoveragePct,
      offlineBackupCoveragePct,
      overallReadinessScore: Math.max(0, Math.min(100, Math.round(rawScore))),
    };
  }

  getOverview(): PhoenixRecoveryOverview {
    const { keySource } = getRecoveryVaultKeyInfo();
    const enrichedAccounts = this.accounts.map((acc) => ({
      ...acc,
      securityHealthScore:
        acc.securityHealthScore ??
        computeAccountSecurityHealth({
          mfaEnabled: acc.mfaEnabled,
          passkeyConfigured: acc.passkeyConfigured,
          trustedDevicesCount: acc.trustedDevicesCount,
        }).score,
    }));
    return {
      accounts: enrichedAccounts,
      cases: [...this.cases],
      providers: this.listProviders(),
      history: this.history.slice(0, 60),
      protectionRecommendations: computeProtectionRecommendations(enrichedAccounts),
      retentionPolicy: { ...this.retentionPolicy },
      readiness: this.computePortfolioReadiness(),
      vaultStatus: {
        encryptedAtRest: true,
        algorithm: 'aes-256-gcm',
        keySource,
        plaintextPasswordsStored: false,
        otpCodesStored: false,
      },
      externalAdapters: [
        {
          name: 'Authorized Credential Breach Feed (e.g. HIBP Enterprise / IdP Risk API)',
          kind: 'breach_feed',
          status: 'adapter_required',
          note: 'Requires host-configured authorized breach feed credentials; never queries unauthorized sources.',
        },
        {
          name: 'Corporate IdP Session Revocation Connector (Okta / Entra / Workspace)',
          kind: 'idp_session_revoke',
          status: 'adapter_required',
          note: 'Requires explicit ApprovalManager grant and bound organization IdP token.',
        },
        {
          name: 'Carrier SIM-Port Protection Status Adapter',
          kind: 'carrier_sim_lock',
          status: 'adapter_required',
          note: 'Requires authorized telecom account API; provide official carrier lock guidance manually otherwise.',
        },
      ],
    };
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const rawCombined = [
      context.task.intent,
      typeof context.task.payload?.notes === 'string' ? context.task.payload.notes : '',
      typeof context.task.payload?.accountLabel === 'string' ? context.task.payload.accountLabel : '',
    ]
      .filter(Boolean)
      .join('\n');

    const secretScan = sanitizeRecoverySecretText(rawCombined);
    const category = detectAccountCategory(
      secretScan.sanitized,
      typeof context.task.payload?.accountCategory === 'string'
        ? (context.task.payload.accountCategory as AccountCategory)
        : undefined
    );
    const scenario = detectRecoveryScenario(
      secretScan.sanitized,
      typeof context.task.payload?.recoveryScenario === 'string'
        ? (context.task.payload.recoveryScenario as RecoveryScenario)
        : undefined
    );
    const provider = resolveProviderProfile(
      category,
      typeof context.task.payload?.providerId === 'string'
        ? context.task.payload.providerId
        : secretScan.sanitized
    );

    const isRecoveryDomain =
      context.intelligence?.primaryDomain === 'identity_recovery' ||
      /\b(account\s*recover|recover\s+(?:my\s+)?account|lost\s+(?:password|phone|sim|authenticator|mfa|backup\s*codes)|changed\s+(?:phone\s+)?number|stolen\s+account|compromised\s+account|locked\s+out|passkey|backup\s*codes?)\b/i.test(
        secretScan.sanitized
      );

    const socEvents = Array.isArray(context.task.payload?.socEvents)
      ? (context.task.payload.socEvents as SocEvent[])
      : undefined;
    const exposureCheck = this.checkAccountExposure({
      accountLabel:
        typeof context.task.payload?.accountLabel === 'string'
          ? sanitizeRecoverySecretText(context.task.payload.accountLabel).sanitized
          : provider.providerName,
      category,
      notes: secretScan.sanitized,
      socEvents,
    });

    const configuredOnPayload = Array.isArray(context.task.payload?.availableMethods)
      ? (context.task.payload.availableMethods as RecoveryMethodKind[]).filter((m) =>
          VALID_RECOVERY_METHODS.has(m)
        )
      : provider.supportedMethods;

    const blockedSet = new Set<RecoveryMethodKind>();
    if (scenario === 'lost_password') blockedSet.add('password_reset');
    if (scenario === 'lost_phone' || scenario === 'lost_sim' || scenario === 'changed_number') blockedSet.add('verified_phone');
    if (scenario === 'lost_authenticator' || scenario === 'lost_mfa_device') blockedSet.add('trusted_device');
    if (scenario === 'missing_backup_codes') blockedSet.add('backup_codes');

    const availableMethods = configuredOnPayload.filter((m) => !blockedSet.has(m));
    const steps = buildScenarioSteps({ category, scenario, provider, availableMethods });
    const supportRequestPacket = buildSupportRequestPacket({
      accountLabel: provider.providerName,
      maskedIdentifier: 'verified-account-holder',
      category,
      scenario,
      provider,
      availableMethods,
    });

    const cyberSocFindings = (context.cyberAssessment?.socAlerts ?? []).map(
      (a) => `Cyber Fortress X alert (${a.severity}): ${a.title}`
    );
    const humanPretexts = context.humanSocial?.socialEngineeringRiskSignals ?? [];

    const securityWarnings = Array.from(
      new Set([
        ...(secretScan.rejectedForSecret
          ? ['Sensitive secret/password/OTP pattern was detected in input and automatically redacted; never disclose passwords or OTPs.']
          : []),
        ...cyberSocFindings,
        ...exposureCheck.suspiciousLoginSignals,
        ...(scenario === 'stolen_or_compromised'
          ? ['Compromised account warning: secure associated primary email and revoke active sessions before rotating downstream credentials.']
          : []),
      ])
    );

    const antiPretextWarnings = Array.from(
      new Set([
        ...humanPretexts,
        ...exposureCheck.socialPretextWarnings,
        'Do not share one-time verification codes (OTP), passwords, or recovery seeds with any support impersonator or third-party service.',
      ])
    );

    let createdCaseId: string | undefined;
    if (isRecoveryDomain && context.task.payload?.persistRecoveryCase !== false) {
      if (
        !context.permissionsGranted ||
        context.permissionsGranted.has('*') ||
        context.permissionsGranted.has('recovery:write')
      ) {
        const created = this.startRecoveryCase({
          accountLabel:
            typeof context.task.payload?.accountLabel === 'string'
              ? sanitizeRecoverySecretText(context.task.payload.accountLabel).sanitized
              : `${provider.providerName} Recovery`,
          category,
          providerId: provider.id,
          scenario,
          actor: 'brain-pipeline',
          permissionsGranted: context.permissionsGranted,
        });
        createdCaseId = created.id;
      }
    }

    const overview = this.getOverview();
    const output: PhoenixRecoveryOutput = {
      engine: 'phoenix_recovery',
      scenarioDetected: scenario,
      categoryDetected: category,
      providerProfile: provider,
      guidanceOnlyDisclaimer: GUIDANCE_ONLY_DISCLAIMER,
      providerControlsDecision: true,
      recoveryConfirmed: false,
      secretSafetyEnforced: {
        plaintextPasswordsRejectedOrRedacted: true,
        otpDisclosureNeverRequested: true,
        mfaBypassBlocked: true,
        encryptedAtRest: true,
        redactionFlags: secretScan.redactedFlags,
      },
      availableMethods,
      remainingRecoveryMethods: availableMethods.map((m) => m.replace(/_/g, ' ')),
      outstandingSteps: steps,
      compromisedAccountPlaybook:
        scenario === 'stolen_or_compromised' ? buildCompromisedPlaybook(provider) : undefined,
      supportRequestPacket,
      identityDocChecklist: [
        'Government photo ID readiness (submit ONLY inside official provider portal, never via chat)',
        'Historical purchase receipts / account creation month estimate (never full card PAN or CVV)',
        category === 'website'
          ? 'DNS registrar TXT-record verification readiness'
          : 'Previously trusted device hardware details & familiar sign-in location',
      ],
      securityWarnings,
      antiPretextWarnings,
      protectionRecommendations: overview.protectionRecommendations,
      estimatedSuccessProbabilityNote:
        availableMethods.length >= 2
          ? `Probabilistic estimate: moderate-to-high recovery readiness (${availableMethods.length} fallback methods remain), subject strictly to ${provider.providerName}'s official verification decision.`
          : `Probabilistic estimate: limited automated channels (${availableMethods.length} left); recovery depends on ${provider.providerName}'s official support/ID review (${provider.estimatedReviewWindow}).`,
      exposureCheck,
      externalAdapters: overview.externalAdapters,
      caseId: createdCaseId,
    };

    context.phoenixRecovery = output;
    this.analysesExecuted += 1;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: isRecoveryDomain
        ? `Phoenix Recovery (${category}/${scenario}): ${availableMethods.length} fallback method(s), ${steps.length} guided step(s) for ${provider.providerName}${createdCaseId ? ` (case ${createdCaseId})` : ''}.`
        : `Phoenix Recovery standby (${overview.accounts.length} encrypted profile(s), AES-256-GCM active, secret-redaction guard passed).`,
      data: { ...output },
      durationMs: Date.now() - start,
      confidence: isRecoveryDomain ? 0.91 : 0.95,
    };
  }

  getState(): Record<string, unknown> {
    return {
      analysesExecuted: this.analysesExecuted,
      registeredAccounts: this.accounts.length,
      activeCases: this.cases.length,
      encryptedAtRest: true,
    };
  }

  reset(): void {
    this.analysesExecuted = 0;
    this.accounts = [];
    this.cases = [];
    this.history = [];
    this.store.saveAccounts([]);
    this.store.saveCases([]);
    this.store.saveHistory([]);
  }
}
