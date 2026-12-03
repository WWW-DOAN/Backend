import { AppDataSource, FriendRequest, Friendship, Block, User } from '../db';
import { In, Not } from 'typeorm';
import { notifyFriendshipChanged } from './friend.notifications';

const friendReqRepo = () => AppDataSource.getRepository(FriendRequest);
const friendshipRepo = () => AppDataSource.getRepository(Friendship);
const blockRepo = () => AppDataSource.getRepository(Block);
const userRepo = () => AppDataSource.getRepository(User);

/* ───── Friend Request ───── */

export async function sendRequest(senderId: string, receiverId: string, message?: string) {
  if (senderId === receiverId) throw new Error('Cannot send request to yourself');

  const existing = await friendReqRepo().findOne({
    where: [
      { senderId, receiverId, status: 'pending' },
      { senderId: receiverId, receiverId: senderId, status: 'pending' },
    ],
  });
  if (existing) throw new Error(existing.senderId === senderId ? 'Request already sent' : 'User already sent you a request');

  const areFriends = await friendshipRepo().findOne({
    where: [
      { userId: senderId, friendId: receiverId },
      { userId: receiverId, friendId: senderId },
    ],
  });
  if (areFriends) throw new Error('Already friends');

  const blocked = await blockRepo().findOne({
    where: [
      { blockerId: senderId, blockedId: receiverId },
      { blockerId: receiverId, blockedId: senderId },
    ],
  });
  if (blocked) throw new Error('Cannot send request');

  const request = await friendReqRepo().save({ senderId, receiverId, requestMessage: message, status: 'pending' });
  await notifyFriendshipChanged('friend_request_created', senderId, receiverId, request.id);
  return request;
}

export async function respondToRequest(requestId: string, userId: string, action: 'accepted' | 'rejected') {
  const req = await friendReqRepo().findOneBy({ id: requestId });
  if (!req) throw new Error('Request not found');
  if (req.receiverId !== userId) throw new Error('Not your request');
  if (req.status !== 'pending') throw new Error('Request already processed');

  if (action === 'accepted' && await blockRepo().findOne({ where: [
    { blockerId: req.senderId, blockedId: req.receiverId },
    { blockerId: req.receiverId, blockedId: req.senderId },
  ] })) throw new Error('Không thể kết bạn khi một trong hai người đang chặn người còn lại');

  await friendReqRepo().update(requestId, { status: action });

  if (action === 'accepted') {
    const friendId1 = req.senderId;
    const friendId2 = req.receiverId;
    await friendshipRepo().save({ userId: friendId1, friendId: friendId2 });
    await friendshipRepo().save({ userId: friendId2, friendId: friendId1 });
  }

  await notifyFriendshipChanged(action === 'accepted' ? 'friend_request_accepted' : 'friend_request_rejected', req.senderId, req.receiverId, requestId);
  return { id: requestId, status: action };
}

export async function cancelRequest(requestId: string, userId: string) {
  const req = await friendReqRepo().findOneBy({ id: requestId });
  if (!req) throw new Error('Request not found');
  if (req.senderId !== userId) throw new Error('Not your request');
  if (req.status !== 'pending') throw new Error('Request already processed');

  await friendReqRepo().update(requestId, { status: 'cancelled' });
  await notifyFriendshipChanged('friend_request_cancelled', req.senderId, req.receiverId, requestId);
  return { id: requestId, status: 'cancelled' };
}

/* ───── List queries ───── */

export async function getFriends(userId: string) {
  const friendships = await friendshipRepo().find({ where: { userId }, relations: [] });
  if (!friendships.length) return [];

  const friendIds = friendships.map(f => f.friendId);
  const users = await userRepo().find({ where: { id: In(friendIds), isActive: true } });
  return users.map(u => ({
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarUrl: u.avatarUrl,
    phone: u.phone,
    friendshipStatus: 'friend' as const,
  }));
}

export async function getPendingRequests(userId: string) {
  const requests = await friendReqRepo().find({
    where: { receiverId: userId, status: 'pending' },
    order: { createdAt: 'DESC' },
  });
  if (!requests.length) return [];

  const senderIds = requests.map(r => r.senderId);
  const users = await userRepo().find({ where: { id: In(senderIds) } });
  const userMap = new Map(users.map(u => [u.id, u]));

  return requests.map(r => {
    const sender = userMap.get(r.senderId);
    return {
      id: r.id,
      requestId: r.id,
      senderId: r.senderId,
      sender: sender ? { id: sender.id, displayName: sender.displayName, avatarUrl: sender.avatarUrl } : null,
      message: r.requestMessage,
      status: r.status,
      createdAt: r.createdAt,
    };
  });
}

export async function getSentRequests(userId: string) {
  const requests = await friendReqRepo().find({
    where: { senderId: userId, status: 'pending' },
    order: { createdAt: 'DESC' },
  });
  if (!requests.length) return [];

  const receiverIds = requests.map(r => r.receiverId);
  const users = await userRepo().find({ where: { id: In(receiverIds) } });
  const userMap = new Map(users.map(u => [u.id, u]));

  return requests.map(r => {
    const receiver = userMap.get(r.receiverId);
    return {
      id: r.id,
      requestId: r.id,
      receiverId: r.receiverId,
      receiver: receiver ? { id: receiver.id, displayName: receiver.displayName, avatarUrl: receiver.avatarUrl } : null,
      status: r.status,
      createdAt: r.createdAt,
    };
  });
}

/* ───── Remove / Block ───── */

export async function isMessagingBlocked(userId: string, targetId: string): Promise<boolean> {
  return Boolean(await blockRepo().findOne({ where: [
    { blockerId: userId, blockedId: targetId },
    { blockerId: targetId, blockedId: userId },
  ] }));
}

export async function removeFriend(userId: string, friendId: string) {
  await friendshipRepo().delete({ userId, friendId });
  await friendshipRepo().delete({ userId: friendId, friendId: userId });
  await notifyFriendshipChanged('friend_removed', userId, friendId);
  return { success: true };
}

export async function blockUser(blockerId: string, blockedId: string, reason?: string) {
  if (blockerId === blockedId) throw new Error('Không thể tự chặn chính mình');
  await AppDataSource.transaction(async manager => {
    const users = manager.getRepository(User);
    const blocker = await users.findOne({ where: { id: blockerId }, lock: { mode: 'pessimistic_write' } });
    const target = await users.findOneBy({ id: blockedId });
    if (!blocker || !target) throw new Error('Người dùng không tồn tại');

    const blocks = manager.getRepository(Block);
    if (!await blocks.findOneBy({ blockerId, blockedId })) {
      await blocks.save({ blockerId, blockedId, reason });
    }
    await manager.getRepository(Friendship).delete([
      { userId: blockerId, friendId: blockedId },
      { userId: blockedId, friendId: blockerId },
    ]);
    await manager.getRepository(FriendRequest).update([
      { senderId: blockerId, receiverId: blockedId, status: 'pending' },
      { senderId: blockedId, receiverId: blockerId, status: 'pending' },
    ], { status: 'cancelled' });
  });
  // Notify after committing so clients reload the updated friendship and block lists.
  await notifyFriendshipChanged('friend_removed', blockerId, blockedId);
  return { success: true };
}

export async function getBlockedUsers(blockerId: string) {
  const blocks = await blockRepo().find({ where: { blockerId }, order: { createdAt: 'DESC' } });
  if (!blocks.length) return [];
  const users = await userRepo().find({ where: { id: In(blocks.map(block => block.blockedId)) } });
  const usersById = new Map(users.map(user => [user.id, user]));
  return blocks.flatMap(block => {
    const user = usersById.get(block.blockedId);
    return user ? [{
      id: user.id, username: user.username, displayName: user.displayName,
      avatarUrl: user.avatarUrl, blockedAt: block.createdAt,
    }] : [];
  });
}

export async function unblockUser(blockerId: string, blockedId: string) {
  await blockRepo().delete({ blockerId, blockedId });
  return { success: true };
}

/* ───── Friendship status helper ───── */

export async function getFriendshipStatus(userId: string, targetId: string): Promise<'none' | 'friend' | 'pending' | string> {
  const isFriend = await friendshipRepo().findOne({
    where: [
      { userId, friendId: targetId },
      { userId: targetId, friendId: userId },
    ],
  });
  if (isFriend) return 'friend';

  const pendingReq = await friendReqRepo().findOne({
    where: [
      { senderId: userId, receiverId: targetId, status: 'pending' },
      { senderId: targetId, receiverId: userId, status: 'pending' },
    ],
  });
  if (pendingReq) return 'pending';

  return 'none';
}
