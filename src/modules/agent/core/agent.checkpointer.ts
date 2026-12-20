import { MemorySaver, type BaseCheckpointSaver } from '@langchain/langgraph';
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import type { MongoClient } from 'mongodb';
import { env } from '@/config/env';

/** Creates a MongoDBSaver backed by the shared MongoClient. */
export function createMongoCheckpointer(client: MongoClient, dbName = env.MONGODB_DB_NAME): BaseCheckpointSaver {
  return new MongoDBSaver({
    client,
    dbName,
    checkpointCollectionName: 'checkpoints',
    checkpointWritesCollectionName: 'checkpoint_writes',
  });
}

/** Creates an in-memory checkpointer for DB-free unit/integration tests. */
export function createMemoryCheckpointer(): BaseCheckpointSaver {
  return new MemorySaver();
}
