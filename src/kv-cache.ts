/** Spill exact float32 KV data to SQLite so long contexts fit in an isolate. */
export function installKvCache(ctx: DurableObjectState): () => void {
  ctx.storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS llm_kv (layer INTEGER, part INTEGER, data BLOB, PRIMARY KEY(layer, part))',
  );
  ctx.storage.sql.exec('DELETE FROM llm_kv');
  const globals = globalThis as unknown as {
    __chibiLoadKv?: (layer: number) => Float32Array;
    __chibiSaveKv?: (layer: number, start: number, values: Float32Array) => void;
  };
  globals.__chibiLoadKv = (layer) => {
    const parts = ctx.storage.sql
      .exec<{ data: ArrayBuffer }>('SELECT data FROM llm_kv WHERE layer = ? ORDER BY part', layer)
      .toArray();
    const length = parts.reduce((total, part) => total + part.data.byteLength, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const { data } of parts) {
      bytes.set(new Uint8Array(data), offset);
      offset += data.byteLength;
    }
    return new Float32Array(bytes.buffer);
  };
  globals.__chibiSaveKv = (layer, start, values) => {
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    ctx.storage.transactionSync(() => {
      const crossing = ctx.storage.sql
        .exec<{
          part: number;
          data: ArrayBuffer;
        }>('SELECT part, data FROM llm_kv WHERE layer = ? AND part < ? AND part + length(data) / 4 > ?', layer, start, start)
        .toArray();
      for (const part of crossing)
        ctx.storage.sql.exec(
          'UPDATE llm_kv SET data = ? WHERE layer = ? AND part = ?',
          part.data.slice(0, (start - part.part) * 4),
          layer,
          part.part,
        );
      ctx.storage.sql.exec('DELETE FROM llm_kv WHERE layer = ? AND part >= ?', layer, start);
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        ctx.storage.sql.exec(
          'INSERT INTO llm_kv(layer, part, data) VALUES(?, ?, ?)',
          layer,
          start + offset / 4,
          bytes.slice(offset, offset + 1024 * 1024),
        );
      }
    });
  };
  return () => {
    delete globals.__chibiLoadKv;
    delete globals.__chibiSaveKv;
    ctx.storage.sql.exec('DELETE FROM llm_kv');
  };
}
