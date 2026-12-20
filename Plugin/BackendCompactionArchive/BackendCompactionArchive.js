#!/usr/bin/env node
'use strict';

/**
 * BackendCompactionArchive · VCP synchronous stdio plugin
 *
 * Exposes ListCompacted / ReadCompacted / SearchCompacted over the pure-backend
 * text-phase recursive compaction archive store so ANY frontend client can
 * losslessly inspect folded originals by spanId.
 */

const { defaultArchiveDir, loadBackendCompactionConfig } = require('../../modules/backendCompaction/config.js');
const { createArchiveStore } = require('../../modules/backendCompaction/archiveStore.js');

function resolveStore(options = {}) {
    if (options.store) return options.store;
    const envDir = process.env.BACKEND_COMPACTION_ARCHIVE_DIR && process.env.BACKEND_COMPACTION_ARCHIVE_DIR.trim();
    if (envDir) {
        return createArchiveStore({ archiveDir: envDir });
    }
    try {
        const cfg = loadBackendCompactionConfig({ seedIfMissing: false });
        if (cfg && cfg.archiveDir) {
            return createArchiveStore({ archiveDir: cfg.archiveDir, maxSpans: cfg.storage.maxSpans });
        }
    } catch {
        // Fallback to default archive dir below.
    }
    return createArchiveStore({ archiveDir: defaultArchiveDir() });
}

function execute(args = {}, options = {}) {
    const input = args && typeof args === 'object' ? args : {};
    const store = resolveStore(options);

    let cmd = String(input.command || input.action || '').trim().toLowerCase();
    if (!cmd) {
        if (input.query) cmd = 'searchcompacted';
        else if (input.spanId || input.id) cmd = 'readcompacted';
        else cmd = 'listcompacted';
    }

    if (cmd === 'listcompacted' || cmd === 'list') {
        return store.listSpans({
            limit: input.limit,
            level: input.level,
        });
    }

    if (cmd === 'readcompacted' || cmd === 'read') {
        return store.readSpan({
            spanId: input.spanId || input.id,
            offset: input.offset,
            limit: input.limit ?? input.maxChars,
            expandChildren: input.expandChildren !== false && input.expandChildren !== 'false',
        });
    }

    if (cmd === 'searchcompacted' || cmd === 'search') {
        return store.searchSpans({
            query: input.query,
            isRegex: input.isRegex === true || input.isRegex === 'true' || input.is_regex === true || input.is_regex === 'true',
            limit: input.limit,
            spanId: input.spanId || input.id || '',
            budgetMs: input.budgetMs,
        });
    }

    throw new Error(`不支持的命令: ${input.command}（可用：ListCompacted / ReadCompacted / SearchCompacted）`);
}

async function main() {
    try {
        let raw = '';
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) {
            raw += chunk;
            if (raw.length > 65536) throw new Error('input-over-budget');
        }
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const data = execute(parsed);
        process.stdout.write(`${JSON.stringify({
            status: 'success',
            result: {
                content: [{ type: 'text', text: JSON.stringify(data) }],
            },
        })}\n`);
    } catch (error) {
        process.stdout.write(`${JSON.stringify({
            status: 'error',
            error: `BackendCompactionArchive: ${error?.message || String(error)}`,
        })}\n`);
        process.exitCode = 1;
    }
}

if (require.main === module) {
    main();
}

module.exports = { execute };
