import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AppDataSource, User, Block, Friendship, FriendRequest } from '../db';
import { blockUser, unblockUser, getBlockedUsers, getFriends, sendRequest, respondToRequest, isMessagingBlocked } from '../friend/friend.service';
import * as notifications from '../friend/friend.notifications';

// Uses a disposable database only; the application's database is never initialized.
test('friend blocking on MariaDB', { skip: !process.env.FRIEND_TEST_DB_HOST }, async t => {
  const source = new DataSource({
    type: 'mariadb', host: process.env.FRIEND_TEST_DB_HOST,
    port: Number(process.env.FRIEND_TEST_DB_PORT || 3306),
    username: 'root', password: 'friend-block-test-only', database: 'friend_block_test',
    entities: [User, Block, Friendship, FriendRequest], synchronize: true,
  });
  await source.initialize();
  t.after(async () => { await source.destroy(); });
  t.mock.method(AppDataSource, 'getRepository', source.getRepository.bind(source) as any);
  t.mock.method(AppDataSource, 'transaction', source.transaction.bind(source) as any);
  const committedBlocks: number[] = [];
  t.mock.method(notifications, 'notifyFriendshipChanged', async (type: notifications.FriendEventType) => {
    if (type === 'friend_removed') committedBlocks.push(await source.getRepository(Block).count());
  });

  const users = source.getRepository(User);
  const [a, b, outsider] = await users.save(['Block A', 'Block B', 'Outsider'].map(displayName => ({
    id: randomUUID(), username: randomUUID(), email: `${randomUUID()}@example.invalid`,
    displayName, passwordHash: 'unused-test-fixture', isActive: true,
  })));
  const blocks = source.getRepository(Block);
  const friends = source.getRepository(Friendship);
  const requests = source.getRepository(FriendRequest);

  await t.test('rejects self-blocking and unknown users without changing friendships', async () => {
    await friends.save([{ userId: a.id, friendId: b.id }, { userId: b.id, friendId: a.id }]);
    await assert.rejects(blockUser(a.id, a.id), /tự chặn/);
    await assert.rejects(blockUser(a.id, randomUUID()), /không tồn tại/);
    assert.equal(await blocks.count(), 0);
    assert.equal(await friends.count(), 2);
  });

  await t.test('atomically removes both friendship directions and cancels pending requests', async () => {
    await requests.save([
      { senderId: a.id, receiverId: b.id, status: 'pending' },
      { senderId: b.id, receiverId: a.id, status: 'pending' },
      { senderId: outsider.id, receiverId: a.id, status: 'pending' },
    ]);
    await blockUser(a.id, b.id);
    assert.equal(await isMessagingBlocked(a.id, b.id), true);
    assert.equal(await isMessagingBlocked(b.id, a.id), true);
    assert.equal(await isMessagingBlocked(a.id, outsider.id), false);
    assert.equal(await friends.count(), 0);
    assert.equal(await requests.countBy({ status: 'cancelled' }), 2);
    assert.equal(await requests.countBy({ senderId: outsider.id, status: 'pending' }), 1);
    assert.deepEqual(committedBlocks, [1], 'notification must observe the committed block');
    const list = await getBlockedUsers(a.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, b.id);
    assert.equal(list[0].displayName, b.displayName);
    assert.ok(list[0].blockedAt);
    assert.equal('passwordHash' in list[0], false);
    assert.deepEqual(await getBlockedUsers(b.id), []);
    assert.deepEqual(await getBlockedUsers(outsider.id), []);
  });

  await t.test('blocks requests in both directions and prevents stale-request acceptance', async () => {
    await assert.rejects(sendRequest(a.id, b.id), /Cannot send request/);
    await assert.rejects(sendRequest(b.id, a.id), /Cannot send request/);
    const stale = await requests.save({ senderId: b.id, receiverId: a.id, status: 'pending' });
    await assert.rejects(respondToRequest(stale.id, a.id, 'accepted'), /đang chặn/);
    assert.equal(await friends.count(), 0);
  });

  await t.test('repeated and concurrent blocks remain idempotent', async () => {
    await Promise.all([blockUser(a.id, b.id), blockUser(a.id, b.id)]);
    assert.equal(await blocks.countBy({ blockerId: a.id, blockedId: b.id }), 1);
    assert.equal(await requests.countBy({ senderId: b.id, receiverId: a.id, status: 'pending' }), 0);
  });

  await t.test('unblocking only removes the current user’s block and never restores friends', async () => {
    await blockUser(b.id, a.id);
    await unblockUser(a.id, b.id);
    assert.equal(await isMessagingBlocked(a.id, b.id), true, 'the other user still has a block');
    assert.deepEqual(await getBlockedUsers(a.id), []);
    assert.equal((await getBlockedUsers(b.id))[0].id, a.id);
    await assert.rejects(sendRequest(a.id, b.id), /Cannot send request/);
    assert.deepEqual(await getFriends(a.id), []);
    await unblockUser(b.id, a.id);
    assert.equal(await isMessagingBlocked(a.id, b.id), false);
    const fresh = await sendRequest(a.id, b.id);
    assert.equal(fresh.status, 'pending');
    assert.equal(await friends.count(), 0);
  });
});
