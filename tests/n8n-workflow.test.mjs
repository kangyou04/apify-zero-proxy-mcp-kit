import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const TEMPLATES_DIR = path.resolve(
  new URL('../n8n-templates', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
);
const WF4_PATH = path.join(TEMPLATES_DIR, '4-cross-platform-ios-android-1star-churn-radar.json');

function runCodeNode(wf, nodeName, items, ctx) {
  const node = wf.nodes.find((n) => n.name === nodeName);
  assert.ok(node, `Missing node ${nodeName}`);
  const fn = new Function('items', '$json', '$', '$getWorkflowStaticData', node.parameters.jsCode);
  const firstJson = items[0]?.json ?? {};
  return fn(items, firstJson, ctx.$, ctx.$getWorkflowStaticData);
}

/**
 * Isolated-execution simulator executing the ACTUAL jsCode from Template #4.
 * Every runIsolated() creates brand-new execution memory (ZERO shared staticData across runs).
 * Google Sheets (`sheetRows`) is the ONLY persistent store between executions.
 */
function createIsolatedWf4Harness({ initialSheetRows = [], minUrgentCount = 3 } = {}) {
  const wf4 = JSON.parse(fs.readFileSync(WF4_PATH, 'utf8'));
  const sheetRows = initialSheetRows.map((r) => ({ ...r }));
  const stats = {
    sheetAppends: 0,
    sheetUpdates: 0,
    openaiCalls: 0,
    slackCalls: 0,
    slackAttempts: 0,
    slackMessages: [],
  };

  function upsertSheetRows(updates) {
    for (const upd of updates) {
      const idx = sheetRows.findIndex((r) => r.uniqueReviewKey === upd.json.uniqueReviewKey);
      assert.ok(idx >= 0, `Expected existing sheet row for ${upd.json.uniqueReviewKey}`);
      sheetRows[idx] = { ...sheetRows[idx], ...upd.json };
      stats.sheetUpdates += 1;
    }
  }

  function runIsolated({
    apifyApps = [],
    initialReadSnapshot = null,
    failSheetsAppend = false,
    failOpenAi = false,
    failClaimDispatchWrite = false,
    failSlack = false,
    crashMidSlack = false,
    failMarkSent = false,
    failMarkFailed = false,
    simulatedElapsedMs = 0,
  } = {}) {
    // Brand-new isolated execution scope: no shared in-memory state with any other run
    const isolatedStaticData = {};
    const nodeOutputs = new Map();
    const $ = (name) => ({
      first: () => nodeOutputs.get(name)?.[0],
      all: () => nodeOutputs.get(name) ?? [],
    });
    const ctx = { $, $getWorkflowStaticData: () => isolatedStaticData };

    nodeOutputs.set('Set Target Apps Config', [{ json: { minUrgentCount } }]);

    try {
      // 1. Normalize & Build Composite Keys
      const normOut = runCodeNode(
        wf4,
        'Normalize & Build Composite Keys',
        apifyApps.map((a) => ({ json: a })),
        ctx,
      );
      nodeOutputs.set('Normalize & Build Composite Keys', normOut);

      // 2. Read Existing Sheet Rows (alwaysOutputData: true -> [{}] if empty)
      const srcRows = initialReadSnapshot !== null ? initialReadSnapshot : sheetRows;
      const readItems = srcRows.length > 0 ? srcRows.map((r) => ({ json: { ...r } })) : [{ json: {} }];
      nodeOutputs.set('Read Existing Sheet Rows', readItems);

      // 3. Reconcile New & Pending Reviews
      const reconcileOut = runCodeNode(wf4, 'Reconcile New & Pending Reviews', readItems, ctx);
      nodeOutputs.set('Reconcile New & Pending Reviews', reconcileOut);

      // 4. Save New Rows First (Storage State)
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

      // 5. Prepare Pending Alert Digest (reads durable Sheet-backed AI summary cache)
      const digestOut = runCodeNode(wf4, 'Prepare Pending Alert Digest', reconcileOut, ctx);
      nodeOutputs.set('Prepare Pending Alert Digest', digestOut);
      const digest = digestOut[0].json;

      // 6. Threshold Gate
      if (digest.totalPendingReviews < digest.minUrgentCount) {
        return {
          alerted: false,
          reason: 'below_threshold',
          digest,
          ambiguousDispatchCount: digest.ambiguousDispatchCount,
          stats: { ...stats },
          sheetRows,
        };
      }

      // 7. OpenAI Cache Gate (using Sheet-persisted aiSummary + aiSummaryHash)
      let claimInput;
      if (digest.hasCachedSummary) {
        claimInput = digestOut;
      } else {
        if (failOpenAi) {
          throw new Error('Simulated OpenAI API 503 failure');
        }
        stats.openaiCalls += 1;
        const aiResp = [
          {
            json: {
              message: {
                content: `AI Triage (${digest.totalPendingReviews} reviews): crash & billing fix.`,
              },
            },
          },
        ];
        nodeOutputs.set('AI Root-Cause Triage Summary', aiResp);
        claimInput = aiResp;
      }

      // 8. Persist AI Cache & Mark Dispatching in Google Sheets BEFORE calling Slack
      const claimUpdates = runCodeNode(wf4, 'Prepare Dispatch Claim Updates', claimInput, ctx);
      nodeOutputs.set('Prepare Dispatch Claim Updates', claimUpdates);
      if (failClaimDispatchWrite) {
        throw new Error('Simulated Sheets dispatching claim write failure');
      }
      upsertSheetRows(claimUpdates);

      // 9. Build single Slack Alert Payload (prevents N Slack messages for N updated rows)
      const slackPayload = runCodeNode(wf4, 'Build Slack Alert Payload', claimUpdates, ctx);
      nodeOutputs.set('Build Slack Alert Payload', slackPayload);
      assert.equal(slackPayload.length, 1, 'Build Slack Alert Payload must emit exactly 1 digest item');

      // 10. Slack Alert (onError: continueErrorOutput)
      if (crashMidSlack) {
        // Hard crash/timeout mid-HTTP-call: error output never runs, rows stay 'dispatching'
        throw new Error('Simulated SIGKILL / mid-Slack network crash');
      }

      stats.slackAttempts += 1;
      if (failSlack) {
        // Confirmed retryable transient Slack rejection (429 ratelimited) -> Output 1 (continueErrorOutput)
        const errItem = [
          {
            json: {
              error:
                typeof failSlack === 'object'
                  ? failSlack
                  : { httpCode: 429, message: 'ratelimited' },
            },
          },
        ];
        const failedUpdates = runCodeNode(wf4, 'Prepare Retryable Failed Updates', errItem, ctx);
        nodeOutputs.set('Prepare Retryable Failed Updates', failedUpdates);
        if (failMarkFailed) {
          throw new Error('Simulated Sheets mark-failed write error');
        }
        upsertSheetRows(failedUpdates);
        return {
          alerted: false,
          slackErrorHandled: true,
          error: errItem[0].json.error.message || 'slack_error',
          digest,
          stats: { ...stats },
          sheetRows,
        };
      }

      // Slack succeeded!
      stats.slackCalls += 1;
      stats.slackMessages.push(slackPayload[0].json.aiSummary);

      // 11. Mark Reviews Notified in Google Sheets (sent)
      const sentUpdates = runCodeNode(wf4, 'Prepare Sent Status Updates', slackPayload, ctx);
      nodeOutputs.set('Prepare Sent Status Updates', sentUpdates);
      if (failMarkSent) {
        throw new Error('Simulated post-Slack Google Sheets mark-sent failure');
      }
      upsertSheetRows(sentUpdates);

      return {
        alerted: true,
        simulatedElapsedMs,
        digest,
        stats: { ...stats },
        sheetRows,
      };
    } catch (err) {
      return {
        alerted: false,
        error: err.message,
        stats: { ...stats },
        sheetRows,
      };
    }
  }

  return { runIsolated, sheetRows, stats };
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
      {
        reviewId: 'ios-r1',
        rating: 1,
        title: 'Crash on launch',
        body: 'App crashes immediately after update',
        appVersion: '2.1',
        updatedAt: '2027-01-01',
      },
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
      {
        reviewId: 'and-r1',
        rating: 1,
        text: 'Charged twice after cancel subscription',
        appVersion: '2.2',
        updatedAt: '2027-01-01',
      },
      {
        reviewId: 'and-r2',
        rating: 1,
        text: 'Login OTP code never arrives',
        appVersion: '2.2',
        updatedAt: '2027-01-01',
      },
    ],
  },
];

test('0. All 5 n8n templates: 7 Apify Header Auth + 2 Sheets OAuth2 requests, 0 URL token query, 0 secrets, valid graph, 0px overlap, WF4 zero staticData', () => {
  const files = fs.readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 5);
  let totalHttpNodes = 0;
  let sheetsHttpNodes = 0;

  for (const f of files) {
    const raw = fs.readFileSync(path.join(TEMPLATES_DIR, f), 'utf8');
    assert.ok(!/"name"\s*:\s*"token"/.test(raw), `${f} still contains URL token query param`);
    assert.ok(!/apify_api_[A-Za-z0-9]+/.test(raw), `${f} must never contain real Apify token`);
    assert.ok(!/sk-[A-Za-z0-9]{16,}/.test(raw), `${f} must never contain OpenAI secret`);

    const wf = JSON.parse(raw);
    const names = new Set(wf.nodes.map((n) => n.name));
    for (const n of wf.nodes) {
      if (n.type === 'n8n-nodes-base.httpRequest') {
        if (n.parameters.nodeCredentialType === 'googleSheetsOAuth2Api') {
          sheetsHttpNodes += 1;
          assert.ok(f.startsWith('4-'));
          assert.equal(n.parameters.authentication, 'predefinedCredentialType');
          assert.equal(n.parameters.url, '=https://sheets.googleapis.com/v4/spreadsheets/{{ encodeURIComponent($("Set Target Apps Config").first().json.radarSpreadsheetId) }}:batchUpdate');
        } else {
          totalHttpNodes += 1;
          assert.match(n.parameters.url, /^https:\/\/api\.apify\.com\//);
          assert.equal(n.parameters.authentication, 'genericCredentialType');
          assert.equal(n.parameters.genericAuthType, 'httpHeaderAuth');
        }
        assert.equal(n.parameters.sendQuery, undefined);
      }
      if (f.startsWith('4-') && n.type === 'n8n-nodes-base.code') {
        assert.ok(
          !String(n.parameters.jsCode || '').includes('$getWorkflowStaticData'),
          'Template #4 must not rely on non-atomic/non-durable $getWorkflowStaticData',
        );
      }
      if (f.startsWith('4-') && n.type === 'n8n-nodes-base.slack') {
        assert.equal(n.onError, 'continueErrorOutput');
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
        const a = boxes[i];
        const b = boxes[j];
        const overlap = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        assert.equal(overlap, false, `${f} overlapping nodes: ${a.name} <-> ${b.name}`);
      }
    }
  }
  assert.equal(totalHttpNodes, 7);
  assert.equal(sheetsHttpNodes, 2);
});

test('1. Reviews 0건: zero sheet writes, zero OpenAI calls, zero Slack alerts, clean exit', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const res = h.runIsolated({ apifyApps: [] });
  assert.equal(res.error, undefined);
  assert.equal(res.alerted, false);
  assert.equal(h.stats.sheetAppends, 0);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
});

test('2. 리뷰 ID 누락: distinct missing-ID reviews get distinct stable composite keys (never merged into 1)', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 2 });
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
  const r1 = h.runIsolated({ apifyApps: appsMissingId });
  assert.equal(r1.alerted, true);
  assert.equal(h.sheetRows.length, 2);
  assert.notEqual(h.sheetRows[0].uniqueReviewKey, h.sheetRows[1].uniqueReviewKey);
  assert.ok(h.sheetRows[0].uniqueReviewKey.includes(':fp:'));

  // Brand-new isolated run with identical missing-ID reviews appends 0 duplicates
  const r2 = h.runIsolated({ apifyApps: appsMissingId });
  assert.equal(r2.alerted, false);
  assert.equal(h.sheetRows.length, 2);
  assert.equal(h.stats.sheetAppends, 2);
  assert.equal(h.stats.slackCalls, 1);
});

test('3. 동일 데이터 2회 별도 실행: Run 1 saves & alerts once; Run 2 appends 0, OpenAI 0, Slack 0', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent' && Boolean(r.alertSentAt)));

  const r2 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, false);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('4. 임계치 미만: saves pending rows to Sheets without calling OpenAI or Slack', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 5 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, false);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'pending'));
});

test('5. 임계치 이상: saves rows, persists AI cache + dispatching, sends 1 Slack alert, marks rows sent', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.equal(h.stats.sheetUpdates, 6); // 3 dispatching claim updates + 3 sent updates
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent' && Boolean(r.aiSummaryHash) && Boolean(r.aiSummary)));
});

test('6. 잠금 우회 대조군은 동일한 초기 스냅샷으로 두 번 발송', () => {
  // Bypassing the named range gate, two overlapping isolated runs that both read the identical initial Sheet snapshot race.
  const hRace = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const sharedInitialSnapshot = [];
  const rA = hRace.runIsolated({ apifyApps: SAMPLE_APPS_3, initialReadSnapshot: sharedInitialSnapshot });
  const rB = hRace.runIsolated({ apifyApps: SAMPLE_APPS_3, initialReadSnapshot: sharedInitialSnapshot });
  assert.equal(rA.alerted, true);
  assert.equal(rB.alerted, true);
  assert.equal(hRace.stats.slackCalls, 2);

  // Once Run A has persisted its rows, any subsequent sequential run observes them and produces 0 duplicates
  const rC = hRace.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(rC.alerted, false);
  assert.equal(hRace.stats.slackCalls, 2);
});

test('7. Sheets 저장 실패: stops before OpenAI and Slack; next isolated run recovers cleanly', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, failSheetsAppend: true });
  assert.ok(r1.error.includes('Sheets'));
  assert.equal(h.stats.sheetAppends, 0);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);

  const r2 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('8. OpenAI 호출 실패: rows stay saved once as pending; separate retry succeeds with 0 duplicate appends', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, failOpenAi: true });
  assert.ok(r1.error.includes('OpenAI'));
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'pending'));

  const r2 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent'));
});

test('9. Slack 전송 실패 후 별도 실행 재시도 (공유 메모리 없음): zero duplicate appends, OpenAI 호출 1회 유지(Sheets 캐시 히트), Slack 재시도 성공', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, failSlack: true });
  assert.equal(r1.slackErrorHandled, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 0);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'alert_failed' && Boolean(r.aiSummary) && Boolean(r.aiSummaryHash)));

  // Completely isolated retry run (ZERO shared staticData): must reuse Sheet-cached AI summary!
  const r2 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1); // Strictly 1, NOT 2!
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent'));

  const r3 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r3.alerted, false);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
});

test('10. 기존 레거시 시트 데이터 호환성: rows without uniqueReviewKey/alertStatus are deduped and NOT re-alerted', () => {
  const legacyRows = [
    { platform: 'iOS', appId: '1232780281', reviewId: 'ios-r1', painPointText: 'App crashes immediately after update', reviewDate: '2027-01-01' },
    { platform: 'Android', appId: 'notion.id', reviewId: 'and-r1', painPointText: 'Charged twice after cancel subscription', reviewDate: '2027-01-01' },
    { platform: 'Android', appId: 'notion.id', reviewId: 'and-r2', painPointText: 'Login OTP code never arrives', reviewDate: '2027-01-01' },
  ];
  const h = createIsolatedWf4Harness({ initialSheetRows: legacyRows, minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r1.alerted, false);
  assert.equal(h.stats.sheetAppends, 0);
  assert.equal(h.stats.openaiCalls, 0);
  assert.equal(h.stats.slackCalls, 0);
});

test('11. [회귀] Slack 성공 후 Sheets sent 상태 갱신 실패 -> 다음 별도 실행에서 Slack 중복 발송 차단(총 1회 유지)', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, failMarkSent: true });
  assert.ok(r1.error.includes('mark-sent'));
  assert.equal(h.stats.slackCalls, 1);
  assert.equal(h.stats.openaiCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'dispatching'));

  // Next completely separate run sees rows in 'dispatching' -> MUST NOT duplicate Slack!
  const r2 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, false);
  assert.equal(r2.ambiguousDispatchCount, 3);
  assert.equal(h.stats.sheetAppends, 3);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1); // Strictly 1, NOT 2!
});

test('12. [회귀] 운영자 수동 복구 정책: dispatching -> pending 전환 시 Sheet 캐시 AI 요약 재사용(OpenAI 0 추가 호출) 후 정상 발송', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  // Simulate mid-Slack hard crash (SIGKILL/timeout where delivery did not happen)
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, crashMidSlack: true });
  assert.ok(r1.error.includes('SIGKILL'));
  assert.equal(h.stats.slackCalls, 0);
  assert.equal(h.stats.openaiCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'dispatching' && Boolean(r.aiSummary)));

  // Automatic next run stays duplicate-safe (0 Slack calls, surfaces ambiguousDispatchCount)
  const r2 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r2.alerted, false);
  assert.equal(r2.ambiguousDispatchCount, 3);
  assert.equal(h.stats.slackCalls, 0);

  // Operator checks Slack, sees no alert arrived, flips alertStatus dispatching -> pending in Sheets
  for (const row of h.sheetRows) row.alertStatus = 'pending';

  // Next run delivers Slack once while reusing Sheet-cached AI summary (OpenAI stays 1!)
  const r3 = h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
  assert.equal(r3.alerted, true);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent'));
});

test('13. [회귀] 5분 초과 장시간 실행: staticData TTL 만료로 인한 오작동/락 탈취 없음', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, simulatedElapsedMs: 12 * 60 * 1000 });
  assert.equal(r1.alerted, true);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  assert.ok(h.sheetRows.every((r) => r.alertStatus === 'sent'));
});

test('14. [B1] Template #2 & #4 strictly retain only rating===1 reviews (drop 5-star and missing-rating without defaulting to 1)', () => {
  // Template #2 Flatten 1-Star Pain Points
  const wf2 = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, '2-shopify-1star-competitor-painpoints.json'), 'utf8'));
  const flatNode = wf2.nodes.find((n) => n.name === 'Flatten 1-Star Pain Points');
  const flatFn = new Function('items', flatNode.parameters.jsCode);
  const wf2Out = flatFn([
    {
      json: {
        name: 'ShopApp',
        handle: 'shop-app',
        reviews: [
          { rating: 5, body: 'Five star' },
          { rating: 1, body: 'Real 1 star' },
          { rating: null, body: 'Missing rating' },
        ],
      },
    },
  ]);
  assert.equal(wf2Out.length, 1);
  assert.equal(wf2Out[0].json.reviewStars, 1);

  // Template #4 Normalize & Build Composite Keys: [1-star, 5-star, missing] -> 1 row only, 0 Slack alerts when threshold=3
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const mixedApps = [
    {
      appStoreUrl: 'https://apps.apple.com/us/app/id1232780281',
      appId: '1232780281',
      name: 'Notion',
      reviews: [
        { reviewId: 'r-one', rating: 1, title: 'Bug', body: 'Real crash', updatedAt: '2027-01-01' },
        { reviewId: 'r-five', rating: 5, title: 'Love', body: 'Awesome', updatedAt: '2027-01-01' },
        { reviewId: 'r-missing', title: 'Blank', body: 'No rating field', updatedAt: '2027-01-01' },
      ],
    },
  ];
  const r1 = h.runIsolated({ apifyApps: mixedApps });
  assert.equal(h.sheetRows.length, 1);
  assert.equal(h.sheetRows[0].reviewStars, 1);
  assert.equal(r1.alerted, false);
  assert.equal(h.stats.slackCalls, 0);
});

test('15. [B2] Slack error taxonomy separates ambiguous transport/500 vs permanent config error vs retryable 429/service_unavailable without raw error dumps', () => {
  const wf4 = JSON.parse(fs.readFileSync(WF4_PATH, 'utf8'));
  const failNode = wf4.nodes.find((n) => n.name === 'Prepare Retryable Failed Updates');
  assert.ok(failNode, 'Expected Prepare Retryable Failed Updates node');
  const runFailNode = (errPayload) => {
    const out = new Map([['Prepare Pending Alert Digest', [{ json: { pendingKeys: ['k1'] } }]]]);
    const $ = (name) => ({ first: () => out.get(name)?.[0], all: () => out.get(name) ?? [] });
    return new Function('items', '$json', '$', '$getWorkflowStaticData', failNode.parameters.jsCode)(
      [{ json: errPayload }],
      errPayload,
      $,
      () => ({}),
    )[0].json;
  };

  // Ambiguous network/500 -> alert_ambiguous (NO auto-retry!), NO raw sensitive string copied
  const eTimeout = runFailNode({ error: { code: 'ETIMEDOUT', message: 'ETIMEDOUT raw internal host 10.0.0.1 token=secret' } });
  assert.equal(eTimeout.alertStatus, 'alert_ambiguous');
  assert.ok(!String(eTimeout.alertError).includes('10.0.0.1'));
  assert.ok(!String(eTimeout.alertError).includes('secret'));

  const e500 = runFailNode({ error: { httpCode: 500, message: 'HTTP 500 Internal Server Error raw body' } });
  assert.equal(e500.alertStatus, 'alert_ambiguous');

  // Config/Auth permanent error -> alert_config_error (NO auto-retry until fixed!)
  const eAuth = runFailNode({ error: { message: 'Slack API error: invalid_auth for fake_bot_tok_12345' } });
  assert.equal(eAuth.alertStatus, 'alert_config_error');
  assert.ok(!String(eAuth.alertError).includes('fake_bot_tok_12345'));

  // Confirmed transient non-delivery (429 ratelimited) -> alert_failed (safe to auto-retry!)
  const eRate = runFailNode({ error: { httpCode: 429, message: 'ratelimited' } });
  assert.equal(eRate.alertStatus, 'alert_failed');
});

test('16. [A5/B4/B5] Template #4 surfaces upstream reviewFetchStatus=error, invalidates AI cache when batch grows, quarantines unknown alertStatus, and publish workflow fails on validate error', () => {
  const wf4 = JSON.parse(fs.readFileSync(WF4_PATH, 'utf8'));
  const normNode = wf4.nodes.find((n) => n.name === 'Normalize & Build Composite Keys');
  const normOut = new Function('items', '$json', '$', '$getWorkflowStaticData', normNode.parameters.jsCode)(
    [{ json: { appStoreUrl: 'https://apps.apple.com/us/app/id1', appId: '1', name: 'App', reviewFetchStatus: 'error', reviewErrorCategory: 'timeout', reviews: [] } }],
    {},
    () => ({ first: () => undefined, all: () => [] }),
    () => ({}),
  );
  assert.equal(normOut[0].json._collectionError, true);

  // B5: Unknown non-empty alertStatus is quarantined as unknown_status (NOT silently treated as sent!)
  const recNode = wf4.nodes.find((n) => n.name === 'Reconcile New & Pending Reviews');
  const out = new Map([['Normalize & Build Composite Keys', [{ json: { _emptyBatch: true } }]]]);
  const $ = (name) => ({ first: () => out.get(name)?.[0], all: () => out.get(name) ?? [] });
  const recRes = new Function('items', '$json', '$', '$getWorkflowStaticData', recNode.parameters.jsCode)(
    [{ json: { uniqueReviewKey: 'iOS:1:id:x1', alertStatus: 'typo_unknown_state', painPointText: 'bug' } }],
    {},
    $,
    () => ({}),
  )[0].json;
  assert.equal(recRes.unknownStatusCount, 1);

  // Workflow YAML must not ignore validation failures with || true
  const pubYaml = fs.readFileSync(
    path.resolve(TEMPLATES_DIR, '../.github/workflows/publish-mcp-registry.yml'),
    'utf8',
  );
  assert.ok(!/validate\s*\|\|\s*true/.test(pubYaml), 'publish-mcp-registry.yml must fail if mcp-publisher validate fails');
});

test('17. [B4/B5] Growing pending batch after retryable Slack error generates fresh OpenAI summary (openaiCalls=2); one-side empty store succeeds cleanly', () => {
  const h = createIsolatedWf4Harness({ minUrgentCount: 3 });
  const r1 = h.runIsolated({ apifyApps: SAMPLE_APPS_3, failSlack: { httpCode: 429, message: 'ratelimited' } });
  assert.equal(r1.slackErrorHandled, true);
  assert.equal(h.stats.openaiCalls, 1);

  // Add 1 brand-new review on retry -> batch hash changes -> fresh OpenAI summary is intentionally generated!
  const appsPlusOne = [
    ...SAMPLE_APPS_3,
    {
      storeUrl: 'https://play.google.com/store/apps/details?id=notion.id',
      appId: 'notion.id',
      title: 'Notion',
      reviews: [{ reviewId: 'and-r3', rating: 1, text: 'Widget blank screen', appVersion: '2.2', updatedAt: '2027-01-02' }],
    },
  ];
  const r2 = h.runIsolated({ apifyApps: appsPlusOne });
  assert.equal(r2.alerted, true);
  assert.equal(h.stats.sheetAppends, 4);
  assert.equal(h.stats.openaiCalls, 2);
  assert.equal(h.stats.slackCalls, 1);

  // B5: Only Android returns reviews (iOS empty) -> still processes cleanly
  const hOneSide = createIsolatedWf4Harness({ minUrgentCount: 2 });
  const rOne = hOneSide.runIsolated({ apifyApps: [SAMPLE_APPS_3[1]] });
  assert.equal(rOne.alerted, true);
  assert.equal(hOneSide.sheetRows.length, 2);
});

test('[R5] ambiguous mixed Slack errors never trigger automatic retries', () => {
  for (const err of [{ httpCode: 503 }, { code: 'ETIMEDOUT' }, { code: 'ECONNRESET' }]) {
    const h = createIsolatedWf4Harness({});
    h.runIsolated({ apifyApps: SAMPLE_APPS_3, failSlack: { ...err, message: 'service_unavailable' } });
    assert.equal(h.sheetRows[0].alertStatus, 'alert_ambiguous');
    h.runIsolated({ apifyApps: SAMPLE_APPS_3 });
    assert.equal(h.stats.slackAttempts, 1);
    assert.equal(h.stats.slackCalls, 0);
  }
});

test('[R3] preserve collection errors through digest and Slack, even below threshold', () => {
  const failed = { appId: 'test', reviewFetchStatus: 'error', reviewErrorCategory: 'timeout', reviews: [] };
  for (const good of [[], SAMPLE_APPS_3]) {
    const h = createIsolatedWf4Harness({});
    const result = h.runIsolated({ apifyApps: [failed, ...good] });
    assert.equal(result.digest.collectionErrorCount, 1);
    assert.equal(result.digest.hasCollectionError, true);
    assert.equal(result.digest.totalPendingReviews, good.length ? 3 : 0);
  }
  const wf = JSON.parse(fs.readFileSync(WF4_PATH, 'utf8'));
  assert.match(wf.nodes.find(n => n.type === 'n8n-nodes-base.slack').parameters.text, /collectionErrorCount/);
  assert.equal(wf.nodes.filter(n => n.type.endsWith('.httpRequest') && n.alwaysOutputData).length, 2);
});

test('[R6] release checksum targets downloaded archive, validate every manifest before publishing', () => {
  const yaml = fs.readFileSync(path.resolve(TEMPLATES_DIR, '../.github/workflows/publish-mcp-registry.yml'), 'utf8');
  assert.ok(yaml.includes('/registry_1.8.42_checksums.txt'));
  assert.ok(yaml.includes('-o mcp-publisher_linux_amd64.tar.gz'));
  assert.match(yaml, /validate\s+done[\s\S]+for f in [^\n]+[\s\S]+mcp-publisher publish/);
});

test('[R3] actual summary-shaped inputs distinguish empty, partial, limited and unavailable stores', () => {
  const ok = { platform: 'iOS', status: 'ok', reviewRows: [] };
  const android = { ...ok, platform: 'Android' };
  for (const [left, right, issues] of [
    [ok, android, 0], [ok, { error: 'opaque' }, 1], [{}, android, 1], [{}, {}, 2],
    [{ ...ok, status: 'failed' }, { ...android, billingError: true }, 2],
    [{ ...ok, chargeLimitReached: true }, android, 1],
  ]) {
    const h = createIsolatedWf4Harness({});
    const r = h.runIsolated({ apifyApps: [left, right] });
    assert.equal(r.digest.collectionErrorCount, issues);
    assert.equal(h.stats.slackAttempts, 0);
    assert.equal(h.stats.openaiCalls, 0);
    assert.equal(h.sheetRows.length, 0);
  }
  for (const platform of ['iOS', 'Android']) {
    const h = createIsolatedWf4Harness({});
    const active = { platform, status: 'partial_failure', reviewRows: SAMPLE_APPS_3 };
    const r = h.runIsolated({ apifyApps: platform === 'iOS' ? [active, android] : [ok, active] });
    assert.equal(r.digest.collectionErrorCount, 1);
    assert.equal(r.digest.totalPendingReviews, 3);
    assert.equal(h.stats.slackAttempts, 1);
  }
});

test('[R5] explicit auth error overrides transient text and store error counts survive', () => {
  const h = createIsolatedWf4Harness({});
  const r = h.runIsolated({
    apifyApps: [{ platform: 'iOS', status: 'partial_failure', reviewRows: SAMPLE_APPS_3, errorCount: 3,
      errors: [1, 2, 3].map(x => ({ stage: 'detail', category: 'timeout', source: String(x) })) }],
    failSlack: { httpCode: 401, message: 'service_unavailable' },
  });
  assert.equal(r.sheetRows[0].alertStatus, 'alert_config_error');
  assert.equal(r.digest.collectionErrorCount, 3);
  assert.equal(r.digest.collectionErrors[0].platform, 'iOS');
});

const radar = JSON.parse(fs.readFileSync(WF4_PATH, 'utf8'));
const named = (name) => radar.nodes.find(n => n.name === name);
const acquire = 'Acquire Radar Lock';
const verify = 'Verify Radar Lock';
const release = 'Release Radar Lock';
const configName = 'Set Target Apps Config';
const cfg = { radarSpreadsheetId: 'sample', lockAnchorSheetId: 42, iosAppIds: ['123'] };
const ctxFor = (records) => ({ $: name => ({ first: () => ({ json: records[name] }) }) });

test('24. Every path to collection holds the same spreadsheet lock and every completed branch releases once', () => {
  const targets = name => (radar.connections[name]?.main || []).flat().map(e => e.node);
  const sources = name => radar.nodes.map(n => n.name).filter(src => targets(src).includes(name));
  assert.deepEqual(targets(configName), [acquire]);
  assert.deepEqual(sources(verify), [acquire]);
  assert.deepEqual(targets(acquire), [verify]);
  assert.deepEqual(targets(verify), ['Extract iOS 1-Star Reviews', 'Extract Android 1-Star Reviews']);
  for (const target of targets(verify)) assert.deepEqual(sources(target), [verify]);
  assert.deepEqual(sources(release), [
    'Below Threshold (Saved Only)', 'Mark Reviews Notified in Google Sheets',
    'Mark Alert Failed (Retriable) in Google Sheets',
  ]);
  for (const n of radar.nodes) {
    if (n.type.endsWith('.stickyNote')) continue;
    if (n.name !== 'Radar Run Result') assert.ok(targets(n.name).length, n.name);
    if (n.type.endsWith('.googleSheets')) {
      assert.equal(n.parameters.documentId.value, '={{ $("Set Target Apps Config").first().json.radarSpreadsheetId }}');
    }
  }
  for (const n of [named(acquire), named(release)]) {
    assert.equal(n.executeOnce, true);
    assert.equal(n.retryOnFail, false);
    assert.equal(n.onError, 'stopWorkflow');
    assert.equal(n.parameters.method, 'POST');
    assert.deepEqual(n.parameters.options, { timeout: 30000 });
  }
});

test('25. Reject incomplete or unrelated acquisition replies before fetching', () => {
  for (const lock of [null, {}, { name: 'wrong', namedRangeId: 'a' },
    { name: 'ChurnRadar_RunLock_v1', namedRangeId: '' },
    { name: 'ChurnRadar_RunLock_v1', namedRangeId: ' ' }]) {
    const json = { spreadsheetId: cfg.radarSpreadsheetId, replies: [{ addNamedRange: { namedRange: lock } }] };
    assert.throws(() => runCodeNode(radar, verify, [{ json }], ctxFor({ [configName]: cfg })), /No verified/);
  }
});

test('26. Competing sessions, stale release and post-Slack interruption are fail-closed', async () => {
  const request = (node, receipt) => {
    const body = named(node).parameters.jsonBody.slice(3, -2);
    return JSON.parse(new Function('$json', '$', 'return ' + body)(cfg, ctxFor({ [verify]: receipt }).$)).requests[0];
  };
  let holder, serial = 0;
  const h = createIsolatedWf4Harness();
  const claim = async () => {
    const { namedRange } = request(acquire).addNamedRange;
    assert.equal(namedRange.name, 'ChurnRadar_RunLock_v1');
    assert.equal(namedRange.range.sheetId, 42);
    if (holder) throw new Error('named range already exists');
    holder = String(++serial);
    const json = { spreadsheetId: 'sample', replies: [{ addNamedRange: { namedRange: { ...namedRange, namedRangeId: holder } } }] };
    return runCodeNode(radar, verify, [{ json }], ctxFor({ [configName]: cfg }))[0].json;
  };
  const unlock = receipt => {
    if (request(release, receipt).deleteNamedRange.namedRangeId === holder) holder = undefined;
  };
  const runs = await Promise.allSettled(Array.from({ length: 20 }, claim));
  const winners = runs.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(runs.filter(r => r.reason?.message === 'named range already exists').length, 19);
  const first = winners[0].value;
  assert.deepEqual(first.iosAppIds, cfg.iosAppIds);
  assert.equal(h.runIsolated({ apifyApps: SAMPLE_APPS_3 }).alerted, true);
  unlock(first);
  const second = await claim();
  unlock(first);
  await assert.rejects(claim, /already exists/);
  assert.equal(h.runIsolated({ apifyApps: SAMPLE_APPS_3 }).alerted, false);
  unlock(second);
  assert.equal(h.stats.openaiCalls, 1);
  assert.equal(h.stats.slackCalls, 1);
  const stale = await claim();
  const interrupted = createIsolatedWf4Harness();
  assert.match(interrupted.runIsolated({ apifyApps: SAMPLE_APPS_3, failMarkSent: true }).error, /mark-sent/);
  assert.equal(interrupted.stats.slackCalls, 1);
  await assert.rejects(claim, /already exists/);
  // Operator has stopped the interrupted owner and confirmed delivery.
  for (const row of interrupted.sheetRows) {
    assert.equal(row.alertStatus, 'dispatching');
    row.alertStatus = 'sent';
  }
  unlock(stale);
  const resumed = await claim();
  assert.equal(interrupted.runIsolated({ apifyApps: SAMPLE_APPS_3 }).alerted, false);
  assert.equal(interrupted.stats.slackCalls, 1);
  unlock(resumed);
});

test('27. Native Sheets schema, RAW input, Slack string errors and final collection warnings', () => {
  const readme = fs.readFileSync(path.resolve(TEMPLATES_DIR, '../README.md'), 'utf8');
  const header = readme.match(/snapshotDate,platform,[^\n]+?uniqueReviewKey/)[0].split(',');
  assert.equal(header.length, 25);
  for (const n of radar.nodes.filter(n => n.type.endsWith('.googleSheets'))) {
    const p = n.parameters;
    if (p.operation === 'read') {
      assert.equal(n.executeOnce, true);
      continue;
    }
    assert.equal(p.options.cellFormat, 'RAW');
    if (p.operation === 'appendOrUpdate') {
      assert.deepEqual(p.columns.schema.map(c => c.id), header);
      assert.deepEqual(p.columns.matchingColumns, ['uniqueReviewKey']);
    }
  }
  for (const name of [acquire, release]) {
    assert.doesNotMatch(named(name).parameters.jsonBody.slice(3, -2), /}}/);
  }
  const digest = { pendingKeys: ['key'], hasCollectionError: true, collectionErrorCount: 2 };
  const ctx = ctxFor({ 'Prepare Pending Alert Digest': digest });
  for (const [error, status] of [['ratelimited', 'alert_failed'], ['invalid_auth', 'alert_config_error'], ['ETIMEDOUT', 'alert_ambiguous']]) {
    const [item] = runCodeNode(radar, 'Prepare Retryable Failed Updates', [{json: {error: 'Slack error: ' + error}}], ctx);
    assert.equal(item.json.alertStatus, status);
  }
  const result = runCodeNode(radar, 'Radar Run Result', [], {
    $: name => ({ first: () => ({ json: digest }), isExecuted: name.startsWith('Below Threshold') }),
  })[0].json;
  assert.equal(result._collectionError, true);
  assert.equal(result.collectionErrorCount, 2);
  assert.equal(result.outcome, 'below_threshold');
});
