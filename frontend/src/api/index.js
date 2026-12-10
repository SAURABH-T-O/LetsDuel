import {
  clearAuthSession,
  getAuthToken,
  getRefreshToken,
  updateAuthTokens,
} from '../utils/session';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';

const SKIP_REFRESH_PATHS = new Set([
  '/auth/login',
  '/auth/signup',
  '/auth/refresh',
  '/auth/logout',
]);

let refreshPromise = null;

export const refreshAccessToken = async () => {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const refreshToken = getRefreshToken();

    try {
      const response = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(refreshToken ? { refreshToken } : {}),
      });

      if (!response.ok) {
        clearAuthSession();
        return false;
      }

      const payload = await response.json().catch(() => ({}));
      const tokens = payload.data || payload;

      if (!tokens.accessToken) {
        clearAuthSession();
        return false;
      }

      updateAuthTokens(tokens);
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
};

const request = async (url, options = {}) => {
  const { _retried = false, ...fetchOptions } = options;
  const token = getAuthToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(fetchOptions.headers || {}),
  };

  const response = await fetch(`${API_BASE_URL}${url}`, {
    credentials: 'include',
    ...fetchOptions,
    headers,
    body: fetchOptions.body
      ? typeof fetchOptions.body === 'string'
        ? fetchOptions.body
        : JSON.stringify(fetchOptions.body)
      : undefined,
  });

  if (response.status === 401 && !_retried && !SKIP_REFRESH_PATHS.has(url)) {
    const refreshed = await refreshAccessToken();
    if (refreshed) {
      return request(url, { ...options, _retried: true });
    }
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(payload.message || payload.error || 'Request failed');
  }

  return payload;
};

export const authApi = {
  login: (credentials) => request('/auth/login', { method: 'POST', body: credentials }),
  signup: (data) => request('/auth/signup', { method: 'POST', body: data }),
  requestCodeforcesVerification: (data) =>
    request('/auth/codeforces/request-verification', { method: 'POST', body: data }),
  verifyCodeforcesHandle: (data) =>
    request('/auth/codeforces/verify', { method: 'POST', body: data }),
  generateResetToken: (data) =>
    request('/auth/forgot-password/token', { method: 'POST', body: data }),
  verifyIdentity: (data) =>
    request('/auth/forgot-password/verify', { method: 'POST', body: data }),
  resetPassword: (data) =>
    request('/auth/forgot-password/reset', { method: 'POST', body: data }),
  me: () => request('/auth/me'),
  logout: () => {
    const refreshToken = getRefreshToken();
    return request('/auth/logout', {
      method: 'POST',
      ...(refreshToken ? { body: { refreshToken } } : {}),
    }).catch(() => ({}));
  },
};

const getCode = (arg) => (typeof arg === 'object' && arg !== null ? arg.roomCode : arg);

export const duelApi = {
  createRoom: (data) => request('/duel-rooms', { method: 'POST', body: data }),
  fetchRoom: (roomCode, { preview = false } = {}) =>
    request(`/duel-rooms/${getCode(roomCode)}${preview ? '?preview=1' : ''}`),
  joinRoom: (roomCode) => request(`/duel-rooms/${getCode(roomCode)}/join`, { method: 'POST' }),
  moveTeamSlot: ({ roomCode, team, slot }) =>
    request(`/duel-rooms/${getCode(roomCode)}/team-slot`, {
      method: 'PATCH',
      body: { team, slot },
    }),
  startContest: (roomCode) => request(`/duel-rooms/${getCode(roomCode)}/start`, { method: 'POST' }),
  leaveRoom: (roomCode) => request(`/duel-rooms/${getCode(roomCode)}/leave`, { method: 'POST' }),
  rematchRoom: (roomCode) => request(`/duel-rooms/${getCode(roomCode)}/rematch`, { method: 'POST' }),
  cancelRoom: (roomCode) => request(`/duel-rooms/${getCode(roomCode)}/cancel`, { method: 'POST' }),
  syncProblemSubmissions: ({ roomCode, problemId, count = 100 }) =>
    request(`/submissions/rooms/${getCode(roomCode)}/problems/${problemId}/sync`, {
      method: 'POST',
      body: { count },
    }),
};

export const problemApi = {
  listTags: () => request('/problems/tags'),
};

export const getApiOrigin = () => API_BASE_URL.replace(/\/api\/?$/, '');