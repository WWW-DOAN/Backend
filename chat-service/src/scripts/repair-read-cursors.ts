import { AppDataSource } from '../db';
import { cacheDeletePattern, closeRedis, connectRedis } from '../redis';

type Candidate = { conversationId: string; userId: string; lastReadAt: string; preciseReadAt: string };

async function main() {
  AppDataSource.setOptions({ synchronize: false });
  await AppDataSource.initialize();
  try {
    const conversationId = process.argv.find((arg) => arg.startsWith('--conversation='))?.split('=')[1];
    if (conversationId && !/^[\da-f-]{36}$/i.test(conversationId)) throw new Error('Invalid conversation ID');
    // Only restore a rounded cursor when exactly one message matches its
    // millisecond. Skip ambiguous matches and already-precise cursors.
    const candidates: Candidate[] = await AppDataSource.query(`
      SELECT reader.conversation_id AS conversationId, reader.user_id AS userId,
        DATE_FORMAT(reader.last_read_at, '%Y-%m-%d %H:%i:%s.%f') AS lastReadAt,
        DATE_FORMAT(MIN(m.created_at), '%Y-%m-%d %H:%i:%s.%f') AS preciseReadAt
      FROM conversation_members AS reader
      INNER JOIN messages AS m ON m.conversation_id = reader.conversation_id
        AND m.created_at >= reader.last_read_at
        AND m.created_at < DATE_ADD(reader.last_read_at, INTERVAL 1000 MICROSECOND)
      WHERE reader.last_read_at IS NOT NULL AND MOD(MICROSECOND(reader.last_read_at), 1000) = 0
        ${conversationId ? 'AND reader.conversation_id = ?' : ''}
      GROUP BY reader.conversation_id, reader.user_id, reader.last_read_at
      HAVING COUNT(*) = 1 AND MIN(m.created_at) > reader.last_read_at
    `, conversationId ? [conversationId] : []);
    console.log(`Read cursors with one precise matching message: ${candidates.length}`);
    if (!process.argv.includes('--apply')) return;
    const affectedUsers = new Set<string>();
    let repaired = 0;
    for (const candidate of candidates) {
      const changed = await AppDataSource.transaction(async (manager) => {
        const result = await manager.query(`
          UPDATE conversation_members SET last_read_at = ?
          WHERE conversation_id = ? AND user_id = ? AND last_read_at = ?
        `, [candidate.preciseReadAt, candidate.conversationId, candidate.userId, candidate.lastReadAt]);
        if (!result.affectedRows) return false;
        await manager.query(`
          UPDATE conversation_summaries AS summary
          INNER JOIN conversation_members AS reader
            ON reader.conversation_id = summary.conversation_id AND reader.user_id = summary.user_id
          SET summary.unread_count = (
            SELECT COUNT(*) FROM messages AS m
            WHERE m.conversation_id = reader.conversation_id AND m.sender_id <> reader.user_id
              AND m.content_type <> 'SYSTEM' AND m.created_at > reader.last_read_at
          )
          WHERE summary.conversation_id = ? AND summary.user_id = ?
        `, [candidate.conversationId, candidate.userId]);
        return true;
      });
      if (changed) { repaired++; affectedUsers.add(candidate.userId); }
    }
    if (affectedUsers.size) {
      await connectRedis();
      await Promise.all([...affectedUsers].map((userId) => cacheDeletePattern(`convlist:${userId}:*`)));
    }
    console.log(`Repaired read cursors and unread counts: ${repaired}`);
  } finally {
    await closeRedis();
    await AppDataSource.destroy();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
