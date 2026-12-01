import { AppDataSource, User, Friendship, FriendRequest } from '../db';
import { publishUserUpdated } from '../rabbitmq';

const userRepo = () => AppDataSource.getRepository(User);
const friendshipRepo = () => AppDataSource.getRepository(Friendship);
const friendReqRepo = () => AppDataSource.getRepository(FriendRequest);

/** Các field người dùng được tự sửa. Mọi field khác bị bỏ qua. */
const PROFILE_FIELDS = [
  'displayName',
  'avatarUrl',
  'bio',
  'gender',
  'dateOfBirth',
  'phone',
] as const;

const strip = ({ passwordHash: _, ...u }: User) => u;

/** Bản public: không trả email/phone của người khác. */
const toPublic = (user: User) => {
  const { email: _email, phone: _phone, ...rest } = strip(user);
  return rest;
};

export async function getById(id: string, includePrivate = false) {
  const user = await userRepo().findOneBy({ id });
  if (!user) throw new Error('User not found');
  return includePrivate ? strip(user) : toPublic(user);
}

export async function getByIds(ids: string[]) {
  if (!ids.length) return [];
  const users = await userRepo()
    .createQueryBuilder('u')
    .where('u.id IN (:...ids)', { ids })
    .getMany();
  return users.map(strip);
}

export async function getAll() {
  const users = await userRepo().find({ where: { isActive: true } });
  return users.map(strip);
}

export async function search(q: string, limit = 20, offset = 0, currentUserId?: string) {
  const users = await userRepo()
    .createQueryBuilder('u')
    .where('(u.display_name LIKE :q OR u.username LIKE :q) AND u.is_active = true', { q: `%${q}%` })
    .limit(limit).offset(offset)
    .getMany();

  if (!currentUserId) return users.map(toPublic);

  const friendIds = (await friendshipRepo().find({
    where: [{ userId: currentUserId }, { friendId: currentUserId }],
  })).flatMap(f => [f.userId === currentUserId ? f.friendId : f.userId]);

  const friendSet = new Set(friendIds);

  const pendingReqs = await friendReqRepo().find({
    where: [
      { senderId: currentUserId, status: 'pending' },
      { receiverId: currentUserId, status: 'pending' },
    ],
  });
  const sentPending = new Set(pendingReqs.filter(r => r.senderId === currentUserId).map(r => r.receiverId));
  const recvPending = new Set(pendingReqs.filter(r => r.receiverId === currentUserId).map(r => r.senderId));

  return users.map(u => {
    const user = toPublic(u);
    let friendshipStatus: string = 'none';
    if (friendSet.has(u.id)) friendshipStatus = 'friend';
    else if (sentPending.has(u.id)) friendshipStatus = 'outgoing';
    else if (recvPending.has(u.id)) friendshipStatus = 'incoming';
    return { ...user, friendshipStatus };
  });
}

export async function updateById(id: string, updates: Partial<User>) {
  const safeUpdates: Partial<User> = {};
  for (const field of PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(updates, field)) {
      (safeUpdates as Record<string, unknown>)[field] = (updates as Record<string, unknown>)[field];
    }
  }

  if (safeUpdates.dateOfBirth && typeof safeUpdates.dateOfBirth === 'string') {
    const parsed = new Date(safeUpdates.dateOfBirth);
    safeUpdates.dateOfBirth = Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }

  if (Object.keys(safeUpdates).length === 0) {
    throw new Error('No valid profile fields to update');
  }

  await userRepo().update(id, safeUpdates);

  const user = await userRepo().findOneBy({ id });
  if (!user) throw new Error('User not found');

  publishUserUpdated(id, {
    id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    email: user.email,
    isActive: user.isActive,
    bio: user.bio,
    gender: user.gender,
    phone: user.phone,
  }).catch(() => {});

  return strip(user);
}
