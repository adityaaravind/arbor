// First-run onboarding: pure helpers shared by the main process and the UI.

export const ONBOARDING_STEPS = ['welcome', 'search', 'import', 'done'] as const;
export type OnboardingStep = typeof ONBOARDING_STEPS[number];

/**
 * Whether to show onboarding at startup. A saved firstRunDone decides. Without one, only a fresh profile
 * (no settings, session or trail file yet) gets it, so people upgrading from an older Arbor are not greeted again.
 */
export function needsFirstRun(saved: { firstRunDone?: unknown }, profileExisted: boolean): boolean {
  if (typeof saved.firstRunDone === 'boolean') return !saved.firstRunDone;
  return !profileExisted;
}
