'use strict';

/**
 * routes/admin/contextContinuity.js
 *
 * CCE（上下文连续性引擎）P0 脱敏只读管理查询端点。
 * 挂载于 /admin_api 下，自动继承 server.js 的 adminAuth('api') 管理员鉴权。
 * 运行于 vcp-main 进程内，直读 contextContinuity.getDefaultEngine() 内存单例。
 *
 * 端点：
 * - GET  /context-continuity/status   查看运行模式、生效配置（脱敏）、epoch 与丢弃统计
 * - GET  /context-continuity/report   查看脱敏聚合报告（支持 ?format=text 输出可读文本）
 * - GET  /context-continuity/events   查看最近脱敏事件（支持 ?limit=1..512&event=类型）
 */

const express = require('express');
const contextContinuity = require('../../modules/contextContinuity');

const ALLOWED_FILTER_EVENTS = new Set([
  'dispatch',
  'stage_diff',
  'settlement',
  'run_summary',
  'drop_summary',
]);

module.exports = function createContextContinuityRouter() {
  const router = express.Router();

  router.get('/context-continuity/status', (_req, res) => {
    const engine = contextContinuity.getDefaultEngine();
    const cfg = engine.getConfig();
    const affinityController = typeof engine.getAffinityController === 'function'
      ? engine.getAffinityController()
      : null;
    const ledger = typeof engine.getLedger === 'function'
      ? engine.getLedger()
      : null;
    const affinityChannels = Array.isArray(cfg.providerAffinity?.channels)
      ? cfg.providerAffinity.channels
      : [];
    res.json({
      success: true,
      mode: engine.getMode(),
      epoch: engine.getEpoch(),
      config: {
        schemaVersion: cfg.schemaVersion,
        mode: cfg.mode,
        scope: cfg.scope,
        diagnostics: cfg.diagnostics,
        limits: cfg.limits,
        telemetry: { persist: Boolean(cfg.telemetry?.persist) },
        features: cfg.features,
        providerAffinity: {
          enabled: Boolean(cfg.features?.providerAffinity),
          channelCount: affinityChannels.length,
          channelIds: affinityChannels.map((c) => c.id),
          retention: cfg.providerAffinity?.retention ?? null,
          maxUnsupportedCache: cfg.providerAffinity?.maxUnsupportedCache ?? 1024,
        },
        crossTurn: {
          enabled: Boolean(cfg.features?.crossTurn),
          enforcement: cfg.crossTurn?.enforcement || 'shadow',
          ragDedupe: Boolean(cfg.crossTurn?.ragDedupe),
          maxTracks: cfg.crossTurn?.maxTracks ?? 128,
          maxLedgerBytes: cfg.crossTurn?.maxLedgerBytes ?? (16 * 1024 * 1024),
          ttlSeconds: cfg.crossTurn?.ttlSeconds ?? 1800,
        },
        sessionSurface: {
          enabled: Boolean(cfg.features?.sessionSurface),
          producerAdapters: Boolean(cfg.features?.producerAdapters),
          coalescedReclaim: Boolean(cfg.features?.coalescedReclaim),
          allowInMemoryPayload: Boolean(cfg.sessionSurface?.allowInMemoryPayload),
        },
      },
      sessionSurface: typeof engine.getSessionSurfaceStats === 'function'
        ? engine.getSessionSurfaceStats()
        : null,
      providerAffinity: affinityController
        ? {
            unsupportedCount: affinityController.getUnsupportedCount(),
            stats: typeof affinityController.getStats === 'function' ? affinityController.getStats() : null,
          }
        : null,
      crossTurn: ledger && typeof ledger.getStats === 'function'
        ? ledger.getStats()
        : null,
      drops: engine.getDropStats(),
    });
  });

  router.get('/context-continuity/report', (req, res) => {
    const engine = contextContinuity.getDefaultEngine();
    const report = engine.getReport();
    if (String(req.query?.format || '').toLowerCase() === 'text') {
      res.type('text/plain; charset=utf-8');
      return res.send(contextContinuity.formatContinuityReport(report));
    }
    res.json({
      success: true,
      mode: engine.getMode(),
      epoch: engine.getEpoch(),
      report,
    });
  });

  router.get('/context-continuity/events', (req, res) => {
    const engine = contextContinuity.getDefaultEngine();
    const rawLimit = Number(req.query?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(512, Math.floor(rawLimit))
      : 100;
    const eventFilter = typeof req.query?.event === 'string' && ALLOWED_FILTER_EVENTS.has(req.query.event)
      ? req.query.event
      : null;

    let events = engine.getEvents();
    if (eventFilter) {
      events = events.filter((e) => e.event === eventFilter);
    }
    const slice = events.slice(-limit);
    res.json({
      success: true,
      mode: engine.getMode(),
      totalMatched: events.length,
      returned: slice.length,
      events: slice,
      drops: engine.getDropStats(),
    });
  });

  router.post('/context-continuity/revoke', express.json(), (req, res) => {
    const engine = contextContinuity.getDefaultEngine();
    const sessionScope = typeof req.body?.sessionScope === 'string' ? req.body.sessionScope.trim() : '';
    if (!sessionScope) {
      return res.status(400).json({ success: false, error: 'missing_session_scope' });
    }
    const affectedRefs = Array.isArray(req.body?.affectedRefs)
      ? req.body.affectedRefs.map((x) => String(x || '').trim()).filter(Boolean)
      : null;
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 64)
      : 'admin_revoke';
    const addForgetRule = req.body?.addForgetRule === true;
    const result = engine.revokeSessionMemory({ sessionScope, affectedRefs, reason, addForgetRule });
    res.json({ success: true, mode: engine.getMode(), epoch: engine.getEpoch(), result });
  });

  router.post('/context-continuity/rollback', express.json(), (req, res) => {
    const engine = contextContinuity.getDefaultEngine();
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 64)
      : 'admin_rollback';
    const result = engine.rollbackSessionSurface(reason);
    res.json({ success: true, mode: engine.getMode(), result });
  });

  return router;
};
