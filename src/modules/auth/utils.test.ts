import { describe, expect, it } from 'vitest';

import { resolveApiErrorCode } from '@/modules/auth/context/AuthContext';
import { readApiErrorMessage } from '@/shared/api';

// The wrong-password regression: /api/auth/login rejects through the global
// AppError handler, whose body is { success:false, error:{ code, message } }.
// The old resolver returned the error OBJECT, which the login alert then tried
// to render as text. These pin the resolvers to always produce a string + code.
const wrongPasswordBody = {
  success: false,
  error: { code: 'AUTH_INVALID_CREDENTIALS', message: 'Invalid username or password' },
};

describe('auth error resolvers', () => {
  it('structured envelope yields the message string', () => {
    expect(readApiErrorMessage(wrongPasswordBody) ?? 'Login failed').toBe('Invalid username or password');
  });

  it('flat { error: string } still works', () => {
    expect(readApiErrorMessage({ error: 'nope' }) ?? 'Login failed').toBe('nope');
  });

  it('null payload falls back', () => {
    expect(readApiErrorMessage(null) ?? 'Login failed').toBe('Login failed');
  });

  it('empty/garbage body falls back, never blank', () => {
    expect(readApiErrorMessage({}) ?? 'Login failed').toBe('Login failed');
    expect(readApiErrorMessage({ error: '' }) ?? 'Login failed').toBe('Login failed');
  });

  it('resolveApiErrorCode reads the envelope code', () => {
    expect(resolveApiErrorCode(wrongPasswordBody)).toBe('AUTH_INVALID_CREDENTIALS');
  });

  it('resolveApiErrorCode reads a top-level code and reports an absent code as null', () => {
    expect(resolveApiErrorCode({ code: 'AUTH_TOKEN_EXPIRED' })).toBe('AUTH_TOKEN_EXPIRED');
    expect(resolveApiErrorCode({ error: 'plain string' })).toBeNull();
    expect(resolveApiErrorCode(null)).toBeNull();
  });
});
