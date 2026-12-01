import { type Db, MongoClient, type ObjectId } from 'mongodb';

export type Role = 'owner' | 'editor' | 'viewer';

export interface User { _id: ObjectId; name: string; email: string; passwordHash: string }
export interface Board { _id: ObjectId; name: string; ownerId: ObjectId; createdAt: Date; updatedAt: Date }
export interface Member { _id: ObjectId; boardId: ObjectId; userId: ObjectId; role: Role; joinedAt: Date }
export interface Column { _id: ObjectId; boardId: ObjectId; name: string; position: number }
export interface Card {
  _id: ObjectId; boardId: ObjectId; columnId: ObjectId; title: string; description: string;
  position: number; priority: 'low' | 'medium' | 'high'; assigneeId: ObjectId | null; labels: string[];
  dueDate: Date | null; createdBy: ObjectId; createdAt: Date; updatedAt: Date; version: number;
}
export interface Comment { _id: ObjectId; boardId: ObjectId; cardId: ObjectId; authorId: ObjectId; content: string; createdAt: Date }
export interface Activity {
  _id: ObjectId; boardId: ObjectId; actorId: ObjectId; actorName: string; action: string;
  entityId: ObjectId; meta: Record<string, unknown>; createdAt: Date;
}
export interface RefreshToken { _id: ObjectId; userId: ObjectId; family: ObjectId; hash: string; revokedAt: Date | null; expiresAt: Date }
export interface Invitation {
  _id: ObjectId; boardId: ObjectId; email: string; role: Role; hash: string; invitedBy: ObjectId;
  createdAt: Date; expiresAt: Date; acceptedBy: ObjectId | null;
}
export interface ProcessedOp { _id: ObjectId; operationId: string; boardId: ObjectId; userId: ObjectId; result: unknown; createdAt: Date }

export let client: MongoClient;
export let db: Db;

export const col = {
  users: () => db.collection<User>('users'),
  boards: () => db.collection<Board>('boards'),
  members: () => db.collection<Member>('boardMembers'),
  columns: () => db.collection<Column>('columns'),
  cards: () => db.collection<Card>('cards'),
  comments: () => db.collection<Comment>('comments'),
  activities: () => db.collection<Activity>('activities'),
  ops: () => db.collection<ProcessedOp>('processedOperations'),
  refreshTokens: () => db.collection<RefreshToken>('refreshTokens'),
  invitations: () => db.collection<Invitation>('invitations'),
};

export async function connectDb(url: string) {
  client = await MongoClient.connect(url);
  db = client.db();
  await Promise.all([
    col.users().createIndex({ email: 1 }, { unique: true }),
    col.members().createIndex({ boardId: 1, userId: 1 }, { unique: true }),
    col.members().createIndex({ userId: 1 }),
    col.columns().createIndex({ boardId: 1, position: 1 }),
    col.cards().createIndex({ boardId: 1, columnId: 1, position: 1 }),
    col.comments().createIndex({ cardId: 1, createdAt: 1 }),
    col.activities().createIndex({ boardId: 1, createdAt: -1 }),
    col.ops().createIndex({ userId: 1, operationId: 1 }, { unique: true }),
    // Dedup only needs to cover client retry windows, so old records expire.
    col.ops().createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 }),
    col.refreshTokens().createIndex({ hash: 1 }, { unique: true }),
    col.refreshTokens().createIndex({ family: 1 }),
    col.refreshTokens().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    col.invitations().createIndex({ hash: 1 }, { unique: true }),
    col.invitations().createIndex({ boardId: 1, email: 1 }),
    col.invitations().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
}
