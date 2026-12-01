// Idempotent demo data: three users (password "password123") sharing one board.
import bcrypt from 'bcryptjs';
import { ObjectId } from 'mongodb';
import { client, col, connectDb } from './db.js';
import { createBoard } from './service.js';

await connectDb(process.env.MONGO_URL ?? 'mongodb://localhost:27017/syncboard');
if (await col.users().findOne({ email: 'alice@example.com' })) {
  console.log('seed: already present');
} else {
  const hash = await bcrypt.hash('password123', 12);
  const [alice, bob, carol] = ['Alice', 'Bob', 'Carol'].map((name) => ({ _id: new ObjectId(), name, email: `${name.toLowerCase()}@example.com`, passwordHash: hash }));
  await col.users().insertMany([alice, bob, carol]);
  const board = await createBoard({ id: alice._id, name: alice.name }, { name: 'Demo board' });
  await col.members().insertMany([
    { _id: new ObjectId(), boardId: board._id, userId: bob._id, role: 'editor', joinedAt: new Date() },
    { _id: new ObjectId(), boardId: board._id, userId: carol._id, role: 'viewer', joinedAt: new Date() },
  ]);
  const cols = await col.columns().find({ boardId: board._id }).sort({ position: 1 }).toArray();
  const now = new Date();
  await col.cards().insertMany(['Set up CI', 'Design board UI', 'Write load test'].map((title, i) => ({
    _id: new ObjectId(), boardId: board._id, columnId: cols[i]._id, title, description: '', position: 1000, priority: 'medium' as const,
    assigneeId: null, labels: [], dueDate: null, createdBy: alice._id, createdAt: now, updatedAt: now, version: 1,
  })));
  console.log('seed: created alice/bob/carol@example.com and "Demo board"');
}
await client.close();
