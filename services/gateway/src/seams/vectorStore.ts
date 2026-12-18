// seams/vectorStore.ts — Strictly tenant-scoped embedding vector store for Seam 4 (Embed).
//
// Stores dense vectors keyed by deterministic tenant-scoped reference IDs
// (`vec:<tenantPrefix>:<sha256Prefix>`) and supports exact cosine similarity search.

import { createHash } from "node:crypto";

export interface StoredEmbedding {
  ref: string;
  tenantId: string;
  text: string;
  vector: number[];
  modelId: string;
  createdAt: string;
}

export interface VectorSearchHit {
  ref: string;
  text: string;
  score: number;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export class EmbeddingVectorStore {
  private readonly maxPerTenant: number;
  private readonly byTenant = new Map<string, Map<string, StoredEmbedding>>();

  constructor(maxPerTenant = 1000) {
    this.maxPerTenant = Math.max(10, maxPerTenant);
  }

  makeRef(tenantId: string, text: string): string {
    const tenantPrefix = tenantId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8) || "tenant";
    const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
    return `vec:${tenantPrefix}:${digest}`;
  }

  put(entry: StoredEmbedding): void {
    let bucket = this.byTenant.get(entry.tenantId);
    if (!bucket) {
      bucket = new Map<string, StoredEmbedding>();
      this.byTenant.set(entry.tenantId, bucket);
    }
    if (bucket.has(entry.ref)) {
      bucket.delete(entry.ref);
    }
    bucket.set(entry.ref, {
      ...entry,
      vector: [...entry.vector],
    });
    while (bucket.size > this.maxPerTenant) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.delete(oldestKey);
    }
  }

  get(tenantId: string, ref: string): StoredEmbedding | undefined {
    const entry = this.byTenant.get(tenantId)?.get(ref);
    if (!entry) return undefined;
    return {
      ...entry,
      vector: [...entry.vector],
    };
  }

  search(tenantId: string, queryVector: readonly number[], topK = 5): VectorSearchHit[] {
    const bucket = this.byTenant.get(tenantId);
    if (!bucket || bucket.size === 0) {
      return [];
    }
    const hits: VectorSearchHit[] = [];
    for (const item of bucket.values()) {
      const score = cosineSimilarity(queryVector, item.vector);
      hits.push({
        ref: item.ref,
        text: item.text,
        score: Number(score.toFixed(6)),
      });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, Math.max(1, topK));
  }
}
