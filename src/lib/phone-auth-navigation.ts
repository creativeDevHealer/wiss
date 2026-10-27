/** An in-place onboarding flow owns its post-authentication destination. */
export function phoneAuthDestination(pathname: string | null, next: string | undefined, mode: 'signup' | 'login' | 'link'): string | null {
  if (mode === 'link') return null;
  const destination = next || (mode === 'signup' ? '/onboarding' : '/dashboard');
  return pathname === destination ? null : destination;
}
