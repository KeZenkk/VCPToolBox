'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Store = require('../Plugin/RAGDiaryPlugin/FoldingStore');
const rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-sync-'));
    const store = new Store(path.join(dir, 'test.db'), {maxEntries: 2, evictCount: 1});
    t.after(() => { store.shutdown(); fs.rmSync(dir, {recursive:true, force:true}); });
    const host = Object.create(rag);
    host.foldingStore = store;
    host.sanitizeForEmbedding = text => text;
    const content = 'a real message for the folding store';
    const key = Store.hashContent(content);
    const sync = () => host._syncContextToFoldingStore([{role:'assistant', content}]);
    return {host, store, key, sync};
}
test('fold sync: matching legacy vector refreshes LRU without decoding the BLOB', t => {
    const {host, store, key, sync} = setup(t);
    store.upsertVector(key, {vector:[1,0]});
    store.upsertVector('older', {vector:[2,0]});
    store.db.prepare('UPDATE folding_entries SET updated_at = CASE WHEN content_hash=? THEN 1 ELSE 2 END').run(key);
    host._getEmbeddingFromCacheOnly = () => assert.fail('should not request a cached replacement');
    const decode = t.mock.method(Store, 'bufferToVector');
    sync();
    assert.equal(decode.mock.callCount(), 0);
    store.upsertVector('third', {vector:[3,0]});
    assert.equal(store.getEntry('older'), null);
    assert.deepEqual(Array.from(store.getEntry(key).vector), [1,0]);
});
test('fold sync: missing, stale projection, invalid storage and no cache preserve existing summaries', t => {
    const {host, store, key, sync} = setup(t);
    host._getEmbeddingFromCacheOnly = () => null;
    sync();
    assert.equal(store.getEntry(key), null);
    store.upsertVector(key, {vector:[1,0], vectorInputHash:'stale'});
    store.upsertSummary(key, 'preserve', 'ready');
    sync();
    assert.equal(store.getEntry(key).vector_input_hash, 'stale');
    let calls = 0;
    host._getEmbeddingFromCacheOnly = () => {calls++;return [0,1];};
    sync(); sync();
    assert.equal(calls, 1);
    for (const value of [null, 'not a blob', Buffer.from([1,2,3])]) {
        store.db.prepare('UPDATE folding_entries SET vector=? WHERE content_hash=?').run(value,key);
        sync();
        const row = store.getEntry(key);
        assert.equal(row.summary, 'preserve');
        assert.equal(row.summary_status, 'ready');
        assert.equal(row.vector_input_hash, key);
        assert.deepEqual(Array.from(row.vector), [0,1]);
    }
    assert.equal(calls, 4);
});
test('fold read: unaligned bytes copy independently in both directions', () => {
    const bytes = Buffer.alloc(9).subarray(1);
    bytes.writeFloatLE(0.5,0);bytes.writeFloatLE(-3,4);
    const v = Store.bufferToVector(bytes);
    v[0] = 7; bytes.writeFloatLE(8,4);
    assert.equal(bytes.readFloatLE(0),0.5);
    assert.equal(v[1],-3);
});
