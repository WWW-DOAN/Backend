import bcrypt from 'bcryptjs';
import { AppDataSource, User, RefreshToken } from '../db';
import { publishUserCreated } from '../rabbitmq';
import { createLoginSession, rotateSession } from './session.service';

const userRepo = () => AppDataSource.getRepository(User);

export async function register(username: string, email: string, password: string, displayName: string, dateOfBirth?: Date, gender?: string, bio?: string, phone?: string) {
  if (await userRepo().findOneBy({ email })) throw new Error('Email already in use');
  if (await userRepo().findOneBy({ username })) throw new Error('Username already taken');

  let parsedDateOfBirth: Date | undefined;
  if (dateOfBirth) {
    const d = new Date(dateOfBirth);
    if (!isNaN(d.getTime())) {
      parsedDateOfBirth = new Date(d.toISOString().split('T')[0]);
    }
  }

  const user = userRepo().create({
    username, 
    email, 
    displayName,
    dateOfBirth: parsedDateOfBirth,
    gender,
    bio,
    phone,
    passwordHash: await bcrypt.hash(password, 10),
  });
  const saved = await userRepo().save(user);
  publishUserCreated({
    id: saved.id,
    username: saved.username,
    displayName: saved.displayName,
    avatarUrl: saved.avatarUrl,
    email: saved.email,
    isActive: saved.isActive,
    bio: saved.bio,
    gender: saved.gender,
    phone: saved.phone,
  }).catch(() => {});
  const { passwordHash: _, ...pub } = saved;
  return pub;
}

export async function login(email: string, password: string) {
  const user = await userRepo().findOneBy({ email });
  if (!user || !user.isActive) throw new Error('Invalid credentials');
  if (!await bcrypt.compare(password, user.passwordHash)) throw new Error('Invalid credentials');

  const tokens = await createLoginSession(user);

  const { passwordHash: _, ...pub } = user;
  return { ...tokens, user: pub };
}

export const refresh = rotateSession;

export async function changePassword(userId: string, oldPassword: string, newPassword: string) {
  const user = await userRepo().findOneBy({ id: userId });
  if (!user) throw new Error('User not found');
  if (!await bcrypt.compare(oldPassword, user.passwordHash)) throw new Error('Current password is incorrect');
  
  user.passwordHash = await bcrypt.hash(newPassword, 10);
  await userRepo().save(user);

  await AppDataSource.getRepository(RefreshToken).delete({ userId });
  return { message: 'Password changed successfully' };
}

export async function logout(userId: string, sessionId: string, refreshToken?: string) {
  await AppDataSource.transaction(async manager => {
    await manager.getRepository(User).findOne({
      where: { id: userId }, lock: { mode: 'pessimistic_write' },
    });
    await manager.getRepository(RefreshToken).delete({
      userId, id: sessionId, ...(refreshToken ? { token: refreshToken } : {}),
    });
  });
}
