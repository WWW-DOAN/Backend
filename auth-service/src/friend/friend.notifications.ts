export type FriendEventType =
  | 'friend_request_created'
  | 'friend_request_accepted'
  | 'friend_request_rejected'
  | 'friend_request_cancelled'
  | 'friend_removed';

export async function notifyFriendshipChanged(
  type: FriendEventType,
  senderId: string,
  receiverId: string,
  requestId?: string,
): Promise<void> {
  const realtimeUrl = process.env.REALTIME_SERVICE_URL || 'http://localhost:8080';
  try {
    const response = await fetch(`${realtimeUrl}/api/v1/internal/friends/notify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': process.env.INTERNAL_API_KEY || '',
      },
      body: JSON.stringify({ type, sender_id: senderId, receiver_id: receiverId, request_id: requestId }),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`Realtime returned ${response.status}`);
  } catch (error) {
    // The saved friendship state remains available when realtime is unavailable.
    console.warn('[friends] Realtime notification failed:', error instanceof Error ? error.message : 'Unknown error');
  }
}
