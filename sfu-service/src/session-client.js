export async function isSessionActive(token, authUrl = process.env.AUTH_SERVICE_URL || 'http://localhost:3001') {
  if (!token) return false;
  try {
    const response = await fetch(`${authUrl}/auth/session`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
