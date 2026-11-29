import { hasCompletedSignup } from './profileValidation';

export const EXPERT_MODAL_SOURCE = 'login-modal';

export function createExpertApplicationDraft(uid: string) {
  return { uid, status: 'draft', source: EXPERT_MODAL_SOURCE };
}

export function getExpertVerificationParams(account: any) {
  const profile = account?.profile;
  const application = account?.expertApplication;
  const languages =
    application?.supportedLanguages ?? profile?.supportedLanguages;
  return {
    language:
      application?.language ||
      languages?.[0] ||
      profile?.practiceLanguage ||
      profile?.nativeLanguage ||
      'English',
    languages,
    quick: application?.source === EXPERT_MODAL_SOURCE,
    ...(application?.status === 'pending'
      ? {
          pendingReview: {
            submittedAt: Number(application.submittedAt || 0),
            reviewDueAt: Number(application.reviewDueAt || 0),
          },
        }
      : {}),
  };
}

export function hasExpertVerificationToResume(account: any) {
  if (account?.isExpert === true) return false;
  const application = account?.expertApplication;
  return (
    application?.status === 'pending' ||
    (application?.status === 'draft' &&
      application.source === EXPERT_MODAL_SOURCE)
  );
}

export function getApprovedExpertRoute(account: any, user: any) {
  if (
    account?.expertApplication?.source === EXPERT_MODAL_SOURCE &&
    !hasCompletedSignup(account)
  ) {
    const { language, languages } = getExpertVerificationParams(account);
    return {
      name: 'Gender',
      params: {
        user,
        existingProfile: account.profile,
        role: 'expert',
        language,
        languages,
        hostApproved: true,
      },
    };
  }
  return { name: 'FemaleBottomTabs' };
}
