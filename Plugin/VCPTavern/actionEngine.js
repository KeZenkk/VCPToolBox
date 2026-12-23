'use strict';

/**
 * VCPTavern · actionEngine.js
 *
 * Declarative, eval-free control-plane action executor for Tavern rules.
 * Supports 5 action families:
 * - guard_tool: block or rewrite tool arguments in `before_tool_exec`
 * - mutate_params: per-hop sampling/inference parameter overrides (whitelisted)
 * - gate_tools: per-hop tool allow/deny gating
 * - set_state / transition: session blackboard mutations & FSM state transitions
 * - trigger_host: whitelisted deterministic host signals (force_compact, notify_user, abort_loop, mark_checkpoint)
 */

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const ALLOWED_MUTATE_PARAMS = new Set([
    'temperature',
    'top_p',
    'top_k',
    'max_tokens',
    'max_completion_tokens',
    'presence_penalty',
    'frequency_penalty',
    'reasoning_effort',
    'thinking_budget',
]);

const ALLOWED_HOST_SIGNALS = new Set([
    'force_compact',
    'notify_user',
    'abort_loop',
    'mark_checkpoint',
]);

function deepClonePlain(obj) {
    if (!obj || typeof obj !== 'object') return {};
    try {
        return JSON.parse(JSON.stringify(obj));
    } catch {
        return {};
    }
}

function getPathValue(root, dotPath) {
    if (!root || typeof root !== 'object' || typeof dotPath !== 'string') return undefined;
    const parts = dotPath.split('.').map(p => p.trim()).filter(Boolean);
    let cur = root;
    for (const part of parts) {
        if (FORBIDDEN_KEYS.has(part) || cur === null || cur === undefined || typeof cur !== 'object') {
            return undefined;
        }
        cur = cur[part];
    }
    return cur;
}

function setPathValue(root, dotPath, value) {
    if (!root || typeof root !== 'object' || typeof dotPath !== 'string') return false;
    const parts = dotPath.split('.').map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) return false;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (FORBIDDEN_KEYS.has(key)) return false;
        if (!cur[key] || typeof cur[key] !== 'object' || Array.isArray(cur[key])) {
            cur[key] = {};
        }
        cur = cur[key];
    }
    const last = parts[parts.length - 1];
    if (FORBIDDEN_KEYS.has(last)) return false;
    cur[last] = value;
    return true;
}

function deletePathValue(root, dotPath) {
    if (!root || typeof root !== 'object' || typeof dotPath !== 'string') return false;
    const parts = dotPath.split('.').map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) return false;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (FORBIDDEN_KEYS.has(key) || !cur[key] || typeof cur[key] !== 'object') return false;
        cur = cur[key];
    }
    const last = parts[parts.length - 1];
    if (FORBIDDEN_KEYS.has(last)) return false;
    delete cur[last];
    return true;
}

function normalizeRuleActions(rule) {
    if (!rule || typeof rule !== 'object') return [];
    const list = [];
    if (Array.isArray(rule.actions)) {
        for (const a of rule.actions) {
            if (a && typeof a === 'object' && a.type) list.push(a);
        }
    }
    if (rule.action && typeof rule.action === 'object' && rule.action.type) {
        list.push(rule.action);
    }
    return list;
}

function inspectActionsCapabilities(rule, flags, defaultPhases = null) {
    const actions = normalizeRuleActions(rule);
    if (actions.length === 0) return;
    for (const act of actions) {
        const type = String(act.type || '').trim().toLowerCase();
        if (type === 'set_state' || type === 'transition') {
            flags.needsSessionState = true;
        } else if (type === 'guard_tool') {
            flags.trackTools = true;
            if (defaultPhases) defaultPhases.add('before_tool_exec');
        }
    }
}

function executeWinningActions(winners, { interaction, sessionState, phase, now = Date.now(), resolveText = null } = {}) {
    const executed = [];
    if (!Array.isArray(winners) || winners.length === 0) {
        return { executed, blackboardDirty: false };
    }

    let blackboardDirty = false;
    let blackboard = null;
    const ensureBlackboard = () => {
        if (!blackboard) {
            if (interaction && interaction._pendingBlackboard && typeof interaction._pendingBlackboard === 'object') {
                blackboard = interaction._pendingBlackboard;
            } else {
                blackboard = deepClonePlain(sessionState?.blackboard || {});
                if (interaction) interaction._pendingBlackboard = blackboard;
            }
        }
        return blackboard;
    };

    for (const entry of winners) {
        const actions = normalizeRuleActions(entry?.rule);
        if (actions.length === 0) continue;
        const ruleId = `${entry.presetName}/${entry.rule.id || entry.rule.name || 'unnamed'}`;

        for (const act of actions) {
            const type = String(act.type || '').trim().toLowerCase();

            if (type === 'guard_tool') {
                const decision = String(act.decision || 'block').trim().toLowerCase();
                const rawMsg = typeof act.message === 'string' ? act.message : '';
                const msg = (rawMsg && typeof resolveText === 'function')
                    ? resolveText(entry, rawMsg)
                    : rawMsg;
                if (interaction) {
                    const current = interaction.pendingToolGuard || {
                        blocked: false,
                        reason: null,
                        message: '',
                        rewrittenArgs: null,
                        byRules: [],
                    };
                    current.byRules.push(ruleId);
                    if (decision === 'block') {
                        current.blocked = true;
                        if (!current.reason) current.reason = String(act.reason || ruleId);
                        if (msg) {
                            current.message = current.message ? `${current.message}\n${msg}` : msg;
                        }
                    } else if (decision === 'rewrite_args' && act.rewriteArgs && typeof act.rewriteArgs === 'object') {
                        current.rewrittenArgs = { ...(current.rewrittenArgs || {}), ...act.rewriteArgs };
                    }
                    interaction.pendingToolGuard = current;
                }
                executed.push({ ruleId, type, decision, phase });
                continue;
            }

            if (type === 'mutate_params') {
                const rawParams = act.params && typeof act.params === 'object' ? act.params : {};
                const applied = {};
                for (const [k, v] of Object.entries(rawParams)) {
                    if (!ALLOWED_MUTATE_PARAMS.has(k)) continue;
                    if (v === undefined) continue;
                    applied[k] = v;
                }
                if (Object.keys(applied).length > 0) {
                    if (interaction) {
                        interaction.requestParamOverrides = {
                            ...(interaction.requestParamOverrides || {}),
                            ...applied,
                        };
                    }
                    executed.push({ ruleId, type, params: applied, phase });
                }
                continue;
            }

            if (type === 'gate_tools') {
                const mode = String(act.mode || 'merge').trim().toLowerCase();
                const allowList = Array.isArray(act.allow)
                    ? act.allow.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
                    : null;
                const denyList = Array.isArray(act.deny)
                    ? act.deny.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
                    : null;
                if (interaction) {
                    if (!interaction.toolGate || mode === 'replace') {
                        interaction.toolGate = { allow: null, deny: new Set() };
                    }
                    if (allowList && allowList.length > 0) {
                        if (!interaction.toolGate.allow) {
                            interaction.toolGate.allow = new Set(allowList);
                        } else {
                            const nextAllow = new Set();
                            for (const t of allowList) {
                                if (interaction.toolGate.allow.has(t)) nextAllow.add(t);
                            }
                            interaction.toolGate.allow = nextAllow;
                        }
                    }
                    if (denyList && denyList.length > 0) {
                        for (const t of denyList) interaction.toolGate.deny.add(t);
                    }
                }
                executed.push({ ruleId, type, allow: allowList, deny: denyList, phase });
                continue;
            }

            if (type === 'set_state') {
                const statePath = typeof act.path === 'string' ? act.path.trim() : '';
                if (!statePath) continue;
                const bb = ensureBlackboard();
                const op = String(act.op || 'set').trim().toLowerCase();
                if (op === 'delete') {
                    deletePathValue(bb, statePath);
                } else if (op === 'inc' || op === 'dec') {
                    const cur = Number(getPathValue(bb, statePath)) || 0;
                    const delta = Number.isFinite(Number(act.delta)) ? Number(act.delta) : 1;
                    setPathValue(bb, statePath, op === 'inc' ? cur + delta : cur - delta);
                } else if (op === 'push') {
                    const prevArr = getPathValue(bb, statePath);
                    const arr = Array.isArray(prevArr) ? [...prevArr] : [];
                    arr.push(act.value);
                    const maxItems = Math.max(1, Math.min(200, Number(act.maxItems) || 50));
                    if (arr.length > maxItems) arr.splice(0, arr.length - maxItems);
                    setPathValue(bb, statePath, arr);
                } else {
                    const val = (typeof act.value === 'string' && typeof resolveText === 'function')
                        ? resolveText(entry, act.value)
                        : act.value;
                    setPathValue(bb, statePath, val);
                }
                blackboardDirty = true;
                executed.push({ ruleId, type, op, path: statePath, phase });
                continue;
            }

            if (type === 'transition') {
                const toState = typeof act.to === 'string' ? act.to.trim() : '';
                if (!toState) continue;
                const field = typeof act.field === 'string' && act.field.trim() ? act.field.trim() : 'stage';
                const bb = ensureBlackboard();
                const currentVal = getPathValue(bb, field);
                if (act.from !== undefined && act.from !== null) {
                    const allowedFrom = Array.isArray(act.from) ? act.from : [act.from];
                    const currentNorm = currentVal === undefined || currentVal === null ? '' : String(currentVal);
                    if (!allowedFrom.map(String).includes(currentNorm)) {
                        continue;
                    }
                }
                setPathValue(bb, `${field}_prev`, currentVal ?? null);
                setPathValue(bb, field, toState);
                setPathValue(bb, `${field}_changedAt`, now);
                blackboardDirty = true;
                executed.push({ ruleId, type, field, from: currentVal ?? null, to: toState, phase });
                continue;
            }

            if (type === 'trigger_host') {
                const signal = String(act.signal || '').trim().toLowerCase();
                if (!ALLOWED_HOST_SIGNALS.has(signal)) continue;
                const payload = act.payload && typeof act.payload === 'object' ? { ...act.payload } : {};
                if (typeof payload.message === 'string' && typeof resolveText === 'function') {
                    payload.message = resolveText(entry, payload.message);
                }
                if (interaction) {
                    if (!Array.isArray(interaction.hostSignals)) interaction.hostSignals = [];
                    interaction.hostSignals.push({ signal, payload, ruleId, phase, ts: now });
                }
                executed.push({ ruleId, type, signal, phase });
            }
        }
    }

    return { executed, blackboardDirty };
}

function applyParamOverridesToBody(requestBody, interaction) {
    const overrides = interaction?.requestParamOverrides;
    if (!requestBody || typeof requestBody !== 'object' || !overrides || typeof overrides !== 'object') {
        return requestBody;
    }
    const keys = Object.keys(overrides);
    if (keys.length === 0) return requestBody;
    const next = { ...requestBody };
    for (const k of keys) {
        if (ALLOWED_MUTATE_PARAMS.has(k) && overrides[k] !== undefined) {
            next[k] = overrides[k];
        }
    }
    return next;
}

function filterToolsByGate(tools, interaction) {
    const gate = interaction?.toolGate;
    if (!Array.isArray(tools) || tools.length === 0 || !gate) return tools;
    const allow = gate.allow instanceof Set && gate.allow.size > 0 ? gate.allow : null;
    const deny = gate.deny instanceof Set && gate.deny.size > 0 ? gate.deny : null;
    if (!allow && !deny) return tools;
    return tools.filter(tool => {
        const rawName = tool?.function?.name || tool?.name || '';
        const name = String(rawName).trim().toLowerCase();
        if (!name) return true;
        if (deny && deny.has(name)) return false;
        if (allow && !allow.has(name)) return false;
        return true;
    });
}

module.exports = {
    ALLOWED_MUTATE_PARAMS,
    ALLOWED_HOST_SIGNALS,
    normalizeRuleActions,
    inspectActionsCapabilities,
    executeWinningActions,
    applyParamOverridesToBody,
    filterToolsByGate,
    getPathValue,
    setPathValue,
};
