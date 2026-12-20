import {
  BaseStore,
  InMemoryStore,
  type GetOperation,
  type Item,
  type ListNamespacesOperation,
  type Operation,
  type OperationResults,
  type PutOperation,
  type SearchOperation,
} from '@langchain/langgraph';
import type { Collection, Db as MongoDb } from 'mongodb';
import { AGENT_COLLECTIONS } from '@/modules/agent/core/agent.mongo';

interface StoreDoc {
  namespace: string[];
  namespaceKey: string;
  key: string;
  value: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const NS_SEP = '/';

function nsKey(namespace: string[]): string {
  return namespace.map((part) => encodeURIComponent(part)).join(NS_SEP);
}

function matchesPrefix(ns: string[], prefix?: readonly string[]): boolean {
  if (!prefix || prefix.length === 0) return true;
  if (ns.length < prefix.length) return false;
  return prefix.every((part, i) => part === '*' || ns[i] === part);
}

function matchesSuffix(ns: string[], suffix?: readonly string[]): boolean {
  if (!suffix || suffix.length === 0) return true;
  if (ns.length < suffix.length) return false;
  const offset = ns.length - suffix.length;
  return suffix.every((part, i) => part === '*' || ns[offset + i] === part);
}

function matchesFilter(
  value: Record<string, unknown>,
  filter?: Record<string, unknown>,
): boolean {
  if (!filter) return true;
  for (const [k, expected] of Object.entries(filter)) {
    if (value[k] !== expected) return false;
  }
  return true;
}

/**
 * MongoDB-backed LangGraph `BaseStore` for Deep Agents long-term memory.
 *
 * Stores user-scoped and agent-scoped memory files (`/memories/*`) across
 * conversations in the `chat_store` collection.
 */
export class MongoBaseStore extends BaseStore {
  private readonly col: Collection<StoreDoc>;

  constructor(db: MongoDb) {
    super();
    this.col = db.collection<StoreDoc>(AGENT_COLLECTIONS.store);
  }

  async batch<Op extends readonly Operation[]>(
    operations: Op,
  ): Promise<OperationResults<Op>> {
    const results: unknown[] = [];

    for (const op of operations) {
      if (this.isGetOp(op)) {
        const doc = await this.col.findOne({
          namespaceKey: nsKey(op.namespace),
          key: op.key,
        });
        results.push(doc ? this.toItem(doc) : null);
      } else if (this.isPutOp(op)) {
        const now = new Date();
        if (op.value === null) {
          await this.col.deleteOne({
            namespaceKey: nsKey(op.namespace),
            key: op.key,
          });
        } else {
          await this.col.updateOne(
            { namespaceKey: nsKey(op.namespace), key: op.key },
            {
              $set: {
                namespace: op.namespace,
                namespaceKey: nsKey(op.namespace),
                key: op.key,
                value: op.value,
                updatedAt: now,
              },
              $setOnInsert: { createdAt: now },
            },
            { upsert: true },
          );
        }
        results.push(undefined);
      } else if (this.isSearchOp(op)) {
        const prefixRegex =
          op.namespacePrefix.length > 0
            ? new RegExp(`^${this.escapeRegex(nsKey(op.namespacePrefix))}(${NS_SEP}|$)`)
            : undefined;
        const docs = await this.col
          .find(prefixRegex ? { namespaceKey: { $regex: prefixRegex } } : {})
          .sort({ updatedAt: -1 })
          .toArray();
        const filtered = docs.filter(
          (d) =>
            matchesPrefix(d.namespace, op.namespacePrefix) &&
            matchesFilter(d.value, op.filter) &&
            (!op.query ||
              JSON.stringify(d.value).toLowerCase().includes(op.query.toLowerCase()) ||
              d.key.toLowerCase().includes(op.query.toLowerCase())),
        );
        const offset = op.offset ?? 0;
        const limit = op.limit ?? 10;
        const page: Array<Item & { score?: number }> = filtered.slice(offset, offset + limit).map((d) => ({
          ...this.toItem(d),
          score: op.query ? 1 : undefined,
        }));
        results.push(page);
      } else if (this.isListNamespacesOp(op)) {
        const docs = await this.col.find({}, { projection: { namespace: 1 } }).toArray();
        const unique = new Map<string, string[]>();
        for (const d of docs) {
          let ns = d.namespace;
          if (!matchesPrefix(ns, op.matchConditions?.find((c) => c.matchType === 'prefix')?.path)) {
            continue;
          }
          if (!matchesSuffix(ns, op.matchConditions?.find((c) => c.matchType === 'suffix')?.path)) {
            continue;
          }
          if (op.maxDepth !== undefined && ns.length > op.maxDepth) {
            ns = ns.slice(0, op.maxDepth);
          }
          unique.set(nsKey(ns), ns);
        }
        const offset = op.offset ?? 0;
        const limit = op.limit ?? 100;
        results.push([...unique.values()].slice(offset, offset + limit));
      } else {
        results.push(undefined);
      }
    }

    return results as OperationResults<Op>;
  }

  private toItem(doc: StoreDoc): Item {
    return {
      key: doc.key,
      value: doc.value,
      namespace: doc.namespace,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  private escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private isGetOp(op: Operation): op is GetOperation {
    return 'key' in op && !('value' in op);
  }

  private isPutOp(op: Operation): op is PutOperation {
    return 'key' in op && 'value' in op;
  }

  private isSearchOp(op: Operation): op is SearchOperation {
    return 'namespacePrefix' in op;
  }

  private isListNamespacesOp(op: Operation): op is ListNamespacesOperation {
    return 'matchConditions' in op || 'maxDepth' in op;
  }
}

/** Creates an in-memory `BaseStore` for DB-free unit/integration tests. */
export function createMemoryStore(): BaseStore {
  return new InMemoryStore();
}
