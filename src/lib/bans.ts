// Banning people from Advent (/admin/bans, and on each submission's page).
// Someone who's banned only ever sees src/pages/banned.astro: the middleware
// checks on every request, so it counts straight away, even if they're already signed in.
import { eq, or, sql } from 'drizzle-orm';
import { db, users, type User } from '../db';
import { isAdmin } from './admin';

const nameOf = (user: User) => user.name ?? user.email ?? user.slackId ?? 'They';

/** Someone who has signed in to Advent, by Slack ID or email. */
export async function findUser(who: string): Promise<User | null> {
  const [user] = await db
    .select()
    .from(users)
    .where(or(eq(users.slackId, who.toUpperCase()), eq(sql`lower(${users.email})`, who.toLowerCase())))
    .limit(1);
  return user ?? null;
}

/** Bans someone, or lets them back in. Says what happened. */
export async function setBanned(user: User, banned: boolean): Promise<{ notice: string } | { error: string }> {
  // (this covers banning yourself, too)
  if (banned && (await isAdmin(user))) return { error: `${nameOf(user)} is an admin, so they can't be banned.` };
  // banning someone twice keeps the first date
  if (banned !== Boolean(user.bannedAt)) {
    await db.update(users).set({ bannedAt: banned ? new Date() : null }).where(eq(users.id, user.id));
  }
  return { notice: banned ? `${nameOf(user)} is banned from Advent.` : `${nameOf(user)} can use Advent again.` };
}
