import { connectDb, disconnectDb } from '../src/db.js';
import { HotPost, ensureFeedIndex } from '../src/hotFeed.js';

await connectDb();
try {
  await HotPost.init();
  console.log('Hot Feed posts indexed:', await ensureFeedIndex());
} finally {
  await disconnectDb();
}
