'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Dedup = require('../ResultDeduplicator');
const pair = () => [1,2].map(id => Object.freeze({id,text:`note-${id}`,score:3-id}));
const ids = rows => rows.map(row => row.id);
const q = new Float32Array([1,0]);

test('hydrated vectors: one norm per row, no metadata on results, fresh on next call', async () => {
    const a = q.slice(), b = q.slice();
    const d = new Dedup({hydrateChunksByIds: async () => [{id:1,vector:a},{id:2,vector:b}]},{dimension:2});
    const seen = [];
    const describe = d._createVectorDescriptor.bind(d);
    d._createVectorDescriptor = value => { if (value === a || value === b) seen.push(value); return describe(value); };
    const first = await d.deduplicate(pair(), q);
    assert.deepEqual(first, [{...pair()[0], _vector:a}]);
    assert.equal(seen.length, 2);
    b.set([0,1]);
    assert.deepEqual(ids(await d.deduplicate(pair(), q)), [1,2]);
    assert.equal(seen.length, 4);
});
test('hydrated vectors: an unaligned byte view is copied; zero, NaN and malformed bytes stay vectorless', async () => {
    const buf = Buffer.alloc(10); buf.writeFloatLE(1,1);
    const values = [buf.subarray(1,9), new Float32Array([NaN,0]), new Float32Array(2), buf];
    const d = new Dedup({hydrateChunksByIds: async list => list.map(id=>({id,vector:values[id-1]}))},{dimension:2,hydrationBatchSize:2});
    const rows = await d.deduplicate([1,2,3,4].map(id=>({id})),q);
    buf.fill(0);
    assert.deepEqual(rows,[{id:1,_vector:q},{id:2},{id:3},{id:4}]);
});
test('hydrated vectors: concurrent requests with identical ids cannot share norms or suffix bounds', async () => {
    let release;
    const wait = new Promise(r=>{release=r;}); let call=0;
    const d = new Dedup({hydrateChunksByIds: async () => {
        const first = ++call === 1; if (first) await wait;
        return [{id:1,vector:q.slice()},{id:2,vector:first?q.slice():new Float32Array([0,1])}];
    }},{dimension:2});
    const pending = d.deduplicate(pair(),q);
    const later = await d.deduplicate(pair(),q); release();
    assert.deepEqual(ids(later),[1,2]); assert.deepEqual(ids(await pending),[1]);
});
test('hydrated vectors: a later batch failure does not use partial vector metadata', async () => {
    const d = new Dedup({hydrateChunksByIds: async ([id]) => {
        if(id===3) throw Error('fixture batch unavailable');
        return [{id,vector:q.slice()}];
    }},{dimension:2,hydrationBatchSize:1});
    const input = [...pair(), {id:3}]; assert.deepEqual(await d.deduplicate(input,q),input);
});

test('preloaded vectors: one scan each without storage or cross-call reuse', async () => {
    let calls=0, scans=0;
    const d = new Dedup({hydrateChunksByIds: async () => { calls++; return []; }},{dimension:2});
    const rows = pair().map(row=>({...row,vector:q.slice()}));
    const describe=d._createVectorDescriptor.bind(d);
    d._createVectorDescriptor=value=>{ if(value && value!==q) scans++; return describe(value); };
    assert.deepEqual(ids(await d.deduplicate(rows,q)),[1]);
    rows[1].vector.set([0,1]);
    assert.deepEqual(ids(await d.deduplicate(rows,q)),[1,2]);
    assert.equal(calls,0); assert.equal(scans,4);
});
test('mixed vectors: do not reuse caller-owned norms over a storage await', async () => {
    const existing = q.slice();
    const d = new Dedup({hydrateChunksByIds: async () => {
        await Promise.resolve(); existing.set([0.3,0]);
        return [{id:2,vector:q.slice()}];
    }},{dimension:2});
    const result = await d.deduplicate([{id:1,vector:existing},{id:2}],q);
    assert.equal(result.length,1);
});
