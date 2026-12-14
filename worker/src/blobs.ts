// What the Worker needs from a blob store. The Workers KV part is kvBlobs; the rest stays portable.
export type Blobs = {
  put(key: string, value: Uint8Array, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
};

export const BASELINE_TTL_S = 7 * 86_400;
export const baselineKey = (ticket: string, run: string, path: string) =>
  `${ticket}/${run}/${path}`;

export function kvBlobs(kv: KVNamespace): Blobs {
  return {
    put: (key, value, ttl) => kv.put(key, value, { expirationTtl: ttl }),
    async get(key) {
      const b = await kv.get(key, "arrayBuffer");
      return b && new Uint8Array(b);
    },
    async list(prefix) {
      const keys: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await kv.list({ prefix, cursor });
        keys.push(...page.keys.map((k) => k.name));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return keys;
    },
    delete: (key) => kv.delete(key),
  };
}

// For tests. The ttl is ignored.
export function memoryBlobs(): Blobs {
  const m = new Map<string, Uint8Array>();
  return {
    async put(key, value) {
      m.set(key, value.slice());
    },
    async get(key) {
      return m.get(key)?.slice() ?? null;
    },
    async list(prefix) {
      return [...m.keys()].filter((k) => k.startsWith(prefix));
    },
    async delete(key) {
      m.delete(key);
    },
  };
}
