import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const TEMPLATES_DIR = path.resolve(new URL('../n8n-templates', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const WF4_PATH = path.join(TEMPLATES_DIR, '4-cross-platform-ios-android-1star-churn-radar.json');

function loadWf(file) {
  return JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, file), 'utf8'));
}

function runCodeNode(wf, nodeName, items, ctx) {
  const node = wf.nodes.find((n) => n.name === nodeName);
  assert.ok(node, `Missing node ${nodeName}`);
  const fn = new Function('items', '$json', '$', '$getWorkflowStaticData', node.parameters.jsCode);
  const firstJson = items[0]?.json ?? {};
  return fn(items, firstJson, ctx.$, ctx.$getWorkflowStaticData);
}

/**
 * Stateful simulator executing the ACTUAL jsCode from Template #4 end-to-end
 * with controllable Google Sheets, OpenAI, and Slack adapters + shared staticData.
 */
function createWf4Harness({ initialSheetRows = [], staticData = {}, minUrgentCount = 3 } = {}) {
  const wf4 = JSON.parse(fs.readFileSync(WF4_PATH, 'utf8'));
  const sheetRows = initialSheetRows.map((r) => ({ ...r }));
  const stats = { sheetAppends: 0, sheetUpdates: 0, openaiCalls: 0, slackCalls: 0, slackMessages: [] };

  function runOnce({
    apifyApps = [],
    failSheetsAppend = false,
    failOpenAi = false,
    failSlack = false,
    holdLockDuringRun = false,
  } = {}) {
    const nodeOutputs = new Map();
    const $ = (name) => ({
      first: () => nodeOutputs.get(name)?.[0],
      all: () => nodeOutputs.get(name) ?? [],
    });
    const $getWorkflowStaticData = () => staticData;
    const ctx = { $, $getWorkflowStaticData };

    nodeOutputs.set('Set Target Apps Config', [{ json: { minUrgentCount } }]);

    // 1. Acquire Run Lock
    const lockOut = runCodeNode(wf4, 'Acquire Run Lock', [{ json: {} }], ctx);
    nodeOutputs.set('Acquire Run Lock', lockOut);
    if (!lockOut[0].json.lockAcquired) {
      return { skippedByLock: true, stats: { ...stats }, sheetRows };
    }

    const releaseLock = (finalItems = [{ json: {} }]) => {
      const rel = runCodeNode(wf4, 'Release Run Lock', finalItems, ctx);
      nodeOutputs.set('Release Run Lock', rel);
    };

    try {
      // 2. Normalize & Build Composite Keys
      const normOut = runCodeNode(wf4, 'Normalize & Build Composite Keys', apifyApps.map((a) => ({ json: a })), ctx);
      nodeOutputs.set('Normalize & Build Composite Keys', normOut);

      // 3. Read Existing Sheet Rows (alwaysOutputData: true -> returns [{}] if empty)
      const readItems = sheetRows.length > 0 ? sheetRows.map((r) => ({ json: { ...r } })) : [{ json: {} }];
      nodeOutputs.set('Read Existing Sheet Rows', readItems);

      // 4. Reconcile New & Pending Reviews
      const reconcileOut = runCodeNode(wf4, 'Reconcile New & Pending Reviews', readItems, ctx);
      nodeOutputs.set('Reconcile New & Pending Reviews', reconcileOut);

      // 5. Save New Rows First (Storage State)
      if (reconcileOut[0].json.newRowCount > 0) {
        const expanded = runCodeNode(wf4, 'Expand New Rows for Sheets', reconcileOut, ctx);
        nodeOutputs.set('Expand New Rows for Sheets', expanded);
        if (failSheetsAppend) {
          throw new Error('Simulated Google Sheets append failure');
        }
        for (const item of expanded) {
          sheetRows.push({ ...item.json });
          stats.sheetAppends += 1;
        }
      }

      // 6. Prepare Pending Alert Digest
      const digestOut = runCodeNode(wf4, 'Prepare Pending Alert Digest', reconcileOut, ctx);
      nodeOutputs.set('Prepare Pending Alert Digest', digestOut);
      const digest = digestOut[0].json;

      // 7. Threshold Gate
      if (digest.totalPendingReviews < digest.minUrgentCount) {
        if (!holdLockDuringRun) releaseLock([{ json: {} }]);
        return { skippedByLock: false, alerted: false, reason: 'below_threshold', digest, stats: { ...stats }, sheetRows };
      }

      // 8. OpenAI Cache Gate -> OpenAI Call (only on cache miss)
      let slackInput;
      if (digest.hasCachedSummary) {
        slackInput = digestOut;
      } else {
        if (failOpenAi) {
          throw new Error('Simulated OpenAI API 503 failure');
        }
        stats.openaiCalls += 1;
        const aiResp = [{ json: { message: { content: `AI Triage (${digest.totalPendingReviews} reviews): crash & billing fix.` } } }];
        nodeOutputs.set('AI Root-Cause Triage Summary', aiResp);
        const cachedOut = runCodeNode(wf4, 'Cache AI Summary', aiResp, ctx);
        nodeOutputs.set('Cache AI Summary', cachedOut);
        slackInput = cachedOut;
      }

      // 9. Slack Alert
      if (failSlack) {
        throw new Error('Simulated Slack webhook 500 failure');
      }
      stats.slackCalls += 1;
      stats.slackMessages.push(slackInput[0].json.aiSummary);

      // 10. Mark Reviews Notified in Google Sheets (appendOrUpdate on uniqueReviewKey)
      const sentUpdates = runCodeNode(wf4, 'Prepare Sent Status Updates', slackInput, ctx);
      nodeOutputs.set('Prepare Sent Status Updates', sentUpdates);
      for (const upd of sentUpdates) {
        const idx = sheetRows.findIndex((r) => r.uniqueReviewKey === upd.json.uniqueReviewKey);
        assert.ok(idx >= 0, `Expected existing sheet row for ${upd.json.uniqueReviewKey}`);
        sheetRows[idx] = { ...sheetRows[idx], ...upd.json };
        stats.sheetUpdates += 1;
      }

      if (!holdLockDuringRun) releaseLock(sentUpdates);
      return { skippedByLock: false, alerted: true, digest, stats: { ...stats }, sheetRows };
    } catch (err) {
      if (!holdLockDuringRun) releaseLock([{ json: {} }]);
      return { skippedByLock: false, alerted: false, error: err.message, stats: { ...stats }, sheetRows };
    }
  }

  return { runOnce, sheetRows, stats, staticData };
}

const SAMPLE_APPS_3 = [
  {
    appStoreUrl: 'https://apps.apple.com/us/app/id1232780281',
    appId: '1232780281',
    name: 'Notion',
    developerName: 'Notion Labs',
    rating: 4.8,
    version: '2.1',
    reviews: [
      { reviewId: 'ios-r1', rating: 1, title: 'Crash on launch', body: 'App crashes immediately after update', appVersion: '2.1', updatedAt: '2027-01-01' },
    ],
  },
  {
    storeUrl: 'https://play.google.com/store/apps/details?id=notion.id',
    appId: 'notion.id',
    title: 'Notion',
    developer: 'Notion Labs',
    developerEmail: 'team@makenotion.com',
    rating: 4.5,
    exactInstalls: 10000000,
    version: '2.2',
    reviews: [
      { reviewId: 'and-r1', rating: 1, text: 'Charged twice after cancel subscription', appVersion: '2.2', updatedAt: '2027-01-01' },
      { reviewId: 'and-r2', rating: 1, text: 'Login OTP code never arrives', appVersion: '2.2', updatedAt: '2027-01-01' },
    ],
  },
];

test('0. All 5 n8n templates: Header Auth only (0 URL token query), 0 secrets, valid graph, 0px overlap', () => {
  const files = fs.readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 5);
  let totalHttpNodes = 0;

  for (const f of files) {
    const raw = fs.readFileSync(path.join(TEMPLATES_DIR, f), 'utf8');
    assert.ok(!/"name"\s*:\s*"token"/.test(raw), `${f} still contains URL token query param`);
    assert.ok(!/apify_api_[A-Za-z0-9]+/.test(raw), `${f} must never contain real Apify token`);
    assert.ok(!/sk-[A-Za-z0-9]{16,}/.test(raw), `${f} must never contain OpenAI secret`);

    const wf = JSON.parse(raw);
    const names = new Set(wf.nodes.map((n) => n.name));
    for (const n of wf.nodes) {
      if (n.type === 'n8n-nodes-base.httpRequest') {
        totalHttpNodes += 1;
        assert.equal(n.parameters.authentication, 'genericCredentialType');
        assert.equal(n.parameters.genericAuthType, 'httpHeaderAuth');
        assert.equal(n.parameters.sendQuery, undefined);
      }
    }
    for (const [src, conn] of Object.entries(wf.connections)) {
      assert.ok(names.has(src), `${f} missing source node ${src}`);
      for (const branch of conn.main) {
        for (const edge of branch) {
          assert.ok(names.has(edge.node), `${f} missing target node ${edge.node}`);
        }
      }
    }

    const boxes = wf.nodes.map((n) => {
      const isNote = n.type === 'n8n-nodes-base.stickyNote';
      return {
        name: n.name,
        x1: n.position[0],
        y1: n.position[1],
        x2: n.position[0] + (isNote ? n.parameters.width : 160),
        y2: n.position[1] + (isNote ? n.parameters.height : 100),
      };
    });
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        const overlap = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        assert.equal(overlap, false, `${f} overlapping nodes: ${a.name} <-> ${b.name}`);
      }
    }
  }
  assert.equal(totalHttpNodes, 7);
});

test('1. Reviews 0건: zero sheet writes, zero OpenAI calls, zero Slack alerts, clean exit', () => {
  const h = createWf4Harness({ minUrgentCount: 3 });
  const res = h.runOnce({ apifyApps: [] });
  assert.equal(res.error, undefined);
  assert.equal(res.alerted, false);
  assert.equal(h.stats.sheetAppends, 0);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
});

test('2. 리뷰 ID 누락: distinct missing-ID reviews get distinct stable composite keys (never merged into 1)', () => {
  const h = createWf4Harness({ minUrgentCount: 2 });
  const appsMissingId = [
    {
      appStoreUrl: 'https://apps.apple.com/us/app/id1232780281',
      appId: '1232780281',
      name: 'Notion',
      reviews: [
        { rating: 1, title: 'Freeze', body: 'Freezes when opening database', updatedAt: '2027-01-01' },
        { rating: 1, title: 'Billing', body: 'Refund denied after double charge', updatedAt: '2027-01-01' },
      ],
    },
  ];
  const r1 = h.runOnce({ apifyApps: appsMissingId });
  assert.equal(r1.alerted, true);
  assert.equal(h.sheetRows.length, 2);
  assert.notEqual(h.sheetRows[0].uniqueReviewKey, h.sheetRows[1].uniqueReviewKey);
  assert.ok(h.sheetRows[0].uniqueReviewKey.includes(':fp:'));
  // Re-running identical missing-ID reviews must match existing keys and append 0 duplicates
  const r2 = h.runOnce({ apifyApps: appsMissingId });
  assert.equal(r2.alerted, false);
  assert.equal(h.sheetRows.length, 2);
  assert.equal(h.stats.sheetAppends, 2);
  assert.equal(h.stats.slackCalls, 1);
});

test('3. 동일 데이터 2회 실행: Run 1 saves & alerts once; Run 2 appends 0, OpenAI 0, Slack 0', () => {
  const h = createWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent' && Boolean(r.alertSentAt)));

  const r2 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, false);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('4. 임계치 미만: saves pending rows to Sheets without calling OpenAI or Slack', () => {
  const h = createWf4Harness({ minUrgentCount: 5 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, false);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'pending'));
});

test('5. 임계치 이상: saves rows, runs OpenAI triage, sends Slack alert, marks rows sent', () => {
  const h = createWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.equal(h.stats.sheetUpdates, 3);
});

test('6. 동시 실행: overlapping execution is skipped immediately by active TTL lock', () => {
  const sharedStatic = {};
  const h = createWf4Harness({ minUrgentCount: 3, staticData: sharedStatic });
  // Run A acquires lock and holds it (simulating in-flight execution)
  const rA = h.runOnce({ apifyApps: SAMPLE_APPS_3, holdLockDuringRun: true });
  assert.equal(rA.skippedByLock, false);
  assert.equal(h.stats.sheetAppends, 3);
  // Concurrent Run B starts while lock is still active -> must skip cleanly
  const rB = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(rB.skippedByLock, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('7. Sheets 저장 실패: stops before OpenAI and Slack, releases lock cleanly for next run', () => {
  const h = createWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3, failSheetsAppend: true });
  assert.ok(r1.error.includes('Sheets'));
  assert.equal(h.stats.sheetAppends, 0);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
  assert.equal(h.staticData.lockOwnerId, null);

  // Recovery run succeeds cleanly
  const r2 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('8. OpenAI 호출 실패: rows stay saved once as pending; retry succeeds without duplicate sheet rows', () => {
  const h = createWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3, failOpenAi: true });
  assert.ok(r1.error.includes('OpenAI'));
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'pending'));

  const r2 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 3); // zero duplicate sheet appends
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent'));
});

test('9. Slack 전송 실패 후 재실행: zero duplicate sheet appends, zero duplicate OpenAI calls (cache hit), retries Slack and marks sent', () => {
  const h = createWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3, failSlack: true });
  assert.ok(r1.error.includes('Slack'));
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 0);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'pending'));

  // Retry after Slack recovers: 0 new sheet appends, 0 extra OpenAI calls (cache hit!), Slack sends 1x
  const r2 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent'));

  // Third run with same data: completely silent
  const r3 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r3.alerted, false);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('10. 기존 레거시 시트 데이터 호환성: rows without uniqueReviewKey/alertStatus are deduped and NOT re-alerted', () => {
  const legacyRows = [
    { platform: 'iOS', appId: '1232780281', reviewId: 'ios-r1', painPointText: 'App crashes immediately after update', reviewDate: '2027-01-01' },
    { platform: 'Android', appId: 'notion.id', reviewId: 'and-r1', painPointText: 'Charged twice after cancel subscription', reviewDate: '2027-01-01' },
    { platform: 'Android', appId: 'notion.id', reviewId: 'and-r2', painPointText: 'Login OTP code never arrives', reviewDate: '2027-01-01' },
  ];
  const h = createWf4Harness({ initialSheetRows: legacyRows, minUrgentCount: 3 });
  const r1 = h.runOnce({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, false);
  assert.equal(h.stats.sheetAppends, 0);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
});
