import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneAuthDestination } from '../../src/lib/phone-auth-navigation';

test('SMS signup leaves new-account adoption and existing-account redirect to onboarding', () => {
  assert.equal(phoneAuthDestination('/onboarding', '/onboarding', 'signup'), null);
  assert.equal(phoneAuthDestination('/onboarding', undefined, 'signup'), null);
});
test('standalone login and signup still navigate, while linking stays in settings', () => {
  assert.equal(phoneAuthDestination('/login', undefined, 'login'), '/dashboard');
  assert.equal(phoneAuthDestination('/register', undefined, 'signup'), '/onboarding');
  assert.equal(phoneAuthDestination('/login', '/settings', 'login'), '/settings');
  assert.equal(phoneAuthDestination('/settings', undefined, 'link'), null);
});
