import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

type SavedRow = {
  id: string;
  userId: string;
  messageId: string;
  conversationId: string;
  savedAt: Date;
};

function harness(options: { member?: boolean; messages?: any[]; saved?: SavedRow[] } = {}) {
  const state = {
    isMember: options.member ?? true,
    saved: options.saved ?? ([] as SavedRow[]),
    messages: options.messages ?? [
      {
        id: 'message-1',
        conversationId: 'conversation-1',
        senderId: 'user-1',
        contentType: 'TEXT',
        content: 'Xin chào',
        attachments: [],
        isDeleted: false,
        createdAt: new Date('2026-12-02T08:00:00.000Z'),
      },
    ],
    conversations: [
      { id: 'conversation-1', type: 'DIRECT', title: 'Tran Thị B', avatarUrl: null },
    ],
  };

  let sequence = 0;
  const nextSavedAt = () => new Date(`2026-12-02T09:00:0${sequence++}.000Z`);

  let cursorDate: Date | null = null;
  const queryBuilder = {
    where() { return this; },
    andWhere(sql: string, params: { cursorDate?: Date }) {
      if (sql.includes('s.saved_at') && params.cursorDate) cursorDate = params.cursorDate;
      return this;
    },
    orderBy() { return this; },
    addOrderBy() { return this; },
    limit() { return this; },
    async getMany() {
      const rows = [...state.saved].sort((a, b) => b.savedAt.getTime() - a.savedAt.getTime());
      return cursorDate ? rows.filter((row) => row.savedAt < cursorDate!) : rows;
    },
  };

  const repositories: Record<string, any> = {
    saved: {
      findOneBy: async (where: Partial<SavedRow>) =>
        state.saved.find(
          (row) => row.userId === where.userId && row.messageId === where.messageId
        ) ?? null,
      create: (row: Omit<SavedRow, 'savedAt'>) => ({ ...row, savedAt: nextSavedAt() }),
      save: async (row: SavedRow) => {
        state.saved.push(row);
        return row;
      },
      delete: async (where: Partial<SavedRow>) => {
        const before = state.saved.length;
        state.saved = state.saved.filter(
          (row) => !(row.userId === where.userId && row.messageId === where.messageId)
        );
        return { affected: before - state.saved.length };
      },
      countBy: async () => state.saved.length,
      createQueryBuilder: () => queryBuilder,
    },
    message: {
      findOneBy: async (where: { id: string }) =>
        state.messages.find((message) => message.id === where.id) ?? null,
      find: async ({ where }: { where: { id: { __in: string[] } } }) =>
        state.messages.filter((message) => where.id.__in.includes(message.id)),
    },
    member: {
      findOneBy: async () => (state.isMember ? { role: 'MEMBER' } : null),
    },
    conversation: {
      find: async ({ where }: { where: { id: { __in: string[] } } }) =>
        state.conversations.filter((conversation) => where.id.__in.includes(conversation.id)),
    },
  };

  const mocks: Record<string, unknown> = {
    typeorm: { In: (ids: string[]) => ({ __in: ids }) },
    uuid: { v4: () => 'saved-1' },
    '../db': {
      AppDataSource: { getRepository: (entity: string) => repositories[entity] },
      Conversation: 'conversation',
      ConversationMember: 'member',
      Message: 'message',
      SavedMessage: 'saved',
    },
    '../auth-client': {
      fetchUsersInfo: async () => new Map([['user-1', { displayName: 'Nguyen Van A' }]]),
    },
    './message.service': {
      parseAttachments: (raw: any) => (Array.isArray(raw) ? raw : []),
      normalizeAttachment: (raw: any) => raw,
      detectContentType: (content: string) => (content ? 'TEXT' : 'MEDIA'),
    },
  };

  const filename = require.resolve('../messages/saved-message.service');
  const result: { exports: Record<string, any> } = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    exports: result.exports,
    module: result,
    require: (name: string) => {
      if (!(name in mocks)) throw new Error(`Unexpected import: ${name}`);
      return mocks[name];
    },
  }, { filename });

  return { service: result.exports as typeof import('../messages/saved-message.service'), state };
}

test('saveMessage creates one row and is idempotent for the same user/message', async () => {
  const { service, state } = harness();
  const first = await service.saveMessage('user-1', 'message-1');
  const second = await service.saveMessage('user-1', 'message-1');

  assert.equal(first.duplicated, false);
  assert.equal(second.duplicated, true);
  assert.equal(first.id, second.id);
  assert.equal(state.saved.length, 1);
  assert.deepEqual(
    { userId: state.saved[0].userId, messageId: state.saved[0].messageId },
    { userId: 'user-1', messageId: 'message-1' }
  );
});

test('saveMessage rejects missing messages and users outside the conversation', async () => {
  await assert.rejects(
    harness().service.saveMessage('user-1', 'missing'),
    /Message not found/
  );

  const outsider = harness({ member: false });
  await assert.rejects(
    outsider.service.saveMessage('user-2', 'message-1'),
    /not a member/
  );
  assert.equal(outsider.state.saved.length, 0);
});

test('listSavedMessages returns message content, sender and conversation with pagination', async () => {
  const { service, state } = harness();
  for (const messageId of ['message-1', 'message-2', 'message-3']) {
    if (messageId !== 'message-1') {
      state.messages.push({
        ...state.messages[0],
        id: messageId,
        body: `Nội dung ${messageId}`,
        content: `Nội dung ${messageId}`,
      });
    }
    await service.saveMessage('user-1', messageId);
  }

  const firstPage = await service.listSavedMessages('user-1', undefined, 2);
  assert.equal(firstPage.items.length, 2);
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.total, 3);
  assert.ok(firstPage.nextCursor);
  assert.equal(firstPage.items[0].available, true);
  assert.equal(firstPage.items[0].message?.senderName, 'Nguyen Van A');
  assert.equal(firstPage.items[0].conversation?.title, 'Tran Thị B');

  const secondPage = await service.listSavedMessages('user-1', firstPage.nextCursor!, 2);
  assert.equal(secondPage.items.length, 1);
  assert.equal(secondPage.hasMore, false);
  assert.equal(secondPage.nextCursor, null);

  const ids = [...firstPage.items, ...secondPage.items].map((item) => item.messageId);
  assert.equal(new Set(ids).size, 3);
});

test('getSavedStatus and unsaveMessage reflect the saved state', async () => {
  const { service } = harness();
  assert.equal((await service.getSavedStatus('user-1', 'message-1')).saved, false);

  await service.saveMessage('user-1', 'message-1');
  assert.equal((await service.getSavedStatus('user-1', 'message-1')).saved, true);

  const removed = await service.unsaveMessage('user-1', 'message-1');
  assert.equal(removed.messageId, 'message-1');
  assert.equal(removed.removed, true);
  const removedAgain = await service.unsaveMessage('user-1', 'message-1');
  assert.equal(removedAgain.messageId, 'message-1');
  assert.equal(removedAgain.removed, false);
  assert.equal((await service.getSavedStatus('user-1', 'message-1')).saved, false);
});
