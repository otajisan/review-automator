import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGh } from '../src/github/gh.js';
import type { PrInfo } from '../src/github/pr.js';
import { ReviewError } from '../src/lib/errors.js';
import { classify } from '../src/review/decision.js';
import type { ReviewOutcome } from '../src/review/run-review.js';
import type { Finding } from '../src/review/schema.js';
import { createService, type ReviewFn } from '../src/service.js';
import { ACTIONS } from '../src/slack/blocks.js';
import { createFileReviewStore } from '../src/store/reviews.js';
import { argsStartWith, fakeExec } from './helpers/fake-exec.js';
import { fakeSlack } from './helpers/fake-slack.js';
import { BASE_SHA, finding, HEAD_SHA, silentLogger, testConfig, testPr } from './helpers/fixtures.js';

const OWNER = 'U0OWNER01';
const REACTIONS_ON = 'slack: { react_to_requests: true }';
const URL = 'https://github.com/acme/api/pull/7';
const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 a
+b
 c
`;

interface World {
  pr: PrInfo;
  /** Per PR number: delay `gh pr view` (ms), or make it fail. */
  viewDelayMs: Record<number, number>;
  viewFails: number[];
  mergedNumbers: number[];
  /** PR is reported MERGED from this many `gh pr view` calls on (models a merge while queued). */
  mergedAfterViews?: number;
  views: number;
  /** The PR's own commits (pulls/{n}/commits), oldest first. */
  prCommits: { sha: string; parents: number }[];
  /** compare/{base}...{sha} file list per commit sha (n defaults to the list length). */
  prFiles: Record<
    string,
    { n?: number; files: { filename: string; status: string; patch: string | null }[] }
  >;
  findings: Finding[];
  apiFailures: number;
  /** stderr of a failing POST; a non-4xx message means the outcome is unknown. */
  apiFailStderr: string;
  /** Whether a failing POST still created the review on GitHub (lost response). */
  apiFailCreates: boolean;
  diffFails: boolean;
  /** Merge base GitHub reports for the PR now; differs from BASE_SHA if the base was rewritten. */
  mergeBase: string;
  /** Reviews already on GitHub, as returned by the reviews list API (NDJSON lines). */
  existingReviews: string[];
}

async function setup(
  opts: { findings?: Finding[]; pr?: Partial<PrInfo>; review?: ReviewFn; configYaml?: string } = {},
) {
  const world: World = {
    pr: testPr(opts.pr),
    findings: opts.findings ?? [],
    viewDelayMs: {},
    viewFails: [],
    mergedNumbers: [],
    views: 0,
    prCommits: [],
    prFiles: {},
    apiFailures: 0,
    apiFailStderr: 'HTTP 422: Unprocessable Entity',
    apiFailCreates: false,
    diffFails: false,
    mergeBase: BASE_SHA,
    existingReviews: [],
  };
  const { exec, calls } = fakeExec([
    [
      argsStartWith('pr', 'view'),
      // Answers for whichever PR number was asked, so one message can link several PRs.
      async (call) => {
        const n = Number(call.args[2]);
        const delay = world.viewDelayMs[n] ?? 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        if (world.viewFails.includes(n)) return { exitCode: 1, stderr: 'HTTP 404: Not Found' };
        world.views += 1;
        const mergedNow = world.mergedAfterViews !== undefined && world.views >= world.mergedAfterViews;
        return JSON.stringify({
          number: n,
          url: `https://github.com/acme/api/pull/${n}`,
          title: world.pr.title,
          state: world.mergedNumbers.includes(n) || mergedNow ? 'MERGED' : world.pr.state,
          isDraft: world.pr.isDraft,
          author: { login: world.pr.author },
          headRefOid: world.pr.headSha,
          baseRefName: world.pr.baseRef,
          body: world.pr.body,
        });
      },
    ],
    [
      argsStartWith('pr', 'diff'),
      () => (world.diffFails ? { exitCode: 1, stderr: 'HTTP 406: diff too large' } : DIFF),
    ],
    [
      (c) => c.args[0] === 'api' && String(c.args[1]).includes('/compare/'),
      (c) => {
        if (!String(c.args[3]).includes('files')) return `${world.mergeBase}\n`;
        const sha = String(c.args[1]).split('...').at(-1) ?? '';
        const entry = world.prFiles[sha] ?? { files: [] };
        return JSON.stringify({ n: entry.n ?? entry.files.length, files: entry.files });
      },
    ],
    [
      (c) => c.args[0] === 'api' && c.args[1] === '--paginate' && String(c.args[2]).endsWith('/commits'),
      () => world.prCommits.map((c) => JSON.stringify(c)).join('\n'),
    ],
    [
      (c) => c.args[0] === 'api' && c.args[1] === '--paginate' && String(c.args[2]).endsWith('/reviews'),
      () => world.existingReviews.join('\n'),
    ],
    [
      (c) => c.args[0] === 'api' && c.args[1] === '--paginate' && String(c.args[2]).endsWith('/files'),
      () => JSON.stringify({ filename: 'src/a.ts', patch: '@@ -1,2 +1,3 @@\n a\n+b\n c' }),
    ],
    [
      argsStartWith('api'),
      (call) => {
        if (world.apiFailures > 0) {
          world.apiFailures -= 1;
          if (world.apiFailCreates) {
            const body = (JSON.parse(call.opts?.input ?? '{}') as { body?: string }).body ?? '';
            world.existingReviews.push(
              JSON.stringify({ user: 'me', html_url: `${URL}#lost`, state: 'APPROVED', body }),
            );
          }
          return { exitCode: 1, stderr: world.apiFailStderr };
        }
        return JSON.stringify({ id: 1, html_url: `${URL}#pullrequestreview-1` });
      },
    ],
  ]);
  const slack = fakeSlack();
  const store = await createFileReviewStore(await mkdtemp(path.join(tmpdir(), 'ra-svc-')));
  const review: ReviewFn =
    opts.review ??
    vi.fn((_ref, _id, o) =>
      Promise.resolve<ReviewOutcome>({
        pr: o.pr,
        headSha: o.pr.headSha,
        baseSha: BASE_SHA,
        result: { complete: true, summary: 'sum', findings: world.findings },
        classified: classify(world.findings),
        costUsd: 0.3,
        numTurns: 3,
        permissionDenials: [],
      }),
    );
  const service = createService({
    config: testConfig(opts.configYaml),
    slack,
    gh: createGh(exec),
    store,
    review,
    logger: silentLogger,
  });
  const apiCalls = () => calls.filter((c) => c.args[0] === 'api' && c.args[1] === '--method');
  return { world, slack, store, service, review, apiCalls };
}

const message = (overrides = {}) => ({
  channel: 'C0WATCH01',
  ts: '100.1',
  user: 'U0REQ0001',
  text: `please review ${URL}`,
  ...overrides,
});

const idOf = (value: string): string => value.split(':')[0] ?? '';

async function reviewed(s: Awaited<ReturnType<typeof setup>>) {
  await s.service.handleMessage(message());
  await s.service.idle();
  const note = s.slack.of('postMessage').find((m) => m['channel'] === 'C0NOTIFY1' && m['blocks']);
  // The button value is `<reviewId>:<nonce>`; tests pass it back exactly as Slack would.
  const value = JSON.stringify(note).match(/"value":"([a-z0-9-]+:[a-f0-9]*)"/)?.[1];
  if (!value) throw new Error('no notification posted');
  return value;
}

describe('handleMessage', () => {
  it('reviews a PR posted in a watched channel and notifies the owner', async () => {
    const s = await setup();

    await reviewed(s);

    const notify = s.slack.of('postMessage').filter((m) => m['channel'] === 'C0NOTIFY1');
    expect(String(notify[0]?.['text'])).toMatch(
      /^Started reviewing <https:\/\/github\.com\/acme\/api\/pull\/7\|/,
    );
    expect(String(notify[1]?.['text'])).toContain(`<@${OWNER}>`);
    // Nothing is written to the channel where the PR was shared: no reactions, no replies.
    expect(s.slack.of('addReaction')).toEqual([]);
    expect(s.slack.of('postMessage').filter((m) => m['channel'] === 'C0WATCH01')).toEqual([]);
  });

  it('says why in the start thread when the PR is merged while the review is being prepared', async () => {
    const s = await setup({
      review: () =>
        Promise.reject(new ReviewError('pr_not_open', 'acme/api#7 was merged while preparing the review')),
    });

    await s.service.handleMessage(message());
    await s.service.idle();

    const [start, reply] = s.slack.of('postMessage');
    expect(String(start?.['text'])).toMatch(/^Started reviewing/);
    expect(reply).toMatchObject({ channel: 'C0NOTIFY1', threadTs: '1001.000' });
    expect(String(reply?.['text'])).toMatch(/Stopped: acme\/api#7 was merged while preparing the review/);
    expect(String(reply?.['text'])).not.toMatch(/failed/);
  });

  it('uses started_message as a template for the start message', async () => {
    const s = await setup({ configYaml: "slack: { started_message: '{pr} のレビューを開始しました' }" });

    await reviewed(s);

    expect(String(s.slack.of('postMessage')[0]?.['text'])).toMatch(/> Add feature のレビューを開始しました$/);
  });

  it('adds reactions to the request only when react_to_requests is on', async () => {
    const s = await setup({ configYaml: 'slack: { react_to_requests: true }' });

    await reviewed(s);

    expect(s.slack.of('addReaction').map((r) => r['name'])).toEqual(['eyes', 'white_check_mark']);
  });

  it.each([
    ['an unwatched channel', { channel: 'C0OTHER01' }],
    ['a bot message', { botId: 'B1' }],
    ['an edit', { subtype: 'message_changed' }],
    ['a repo outside allowed_repos', { text: 'https://github.com/evil/repo/pull/1' }],
    ['a message without a PR link', { text: 'hello' }],
  ])('ignores %s', async (_name, overrides) => {
    const s = await setup();

    await s.service.handleMessage(message(overrides));
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
  });

  it('does not review the same head twice', async () => {
    const s = await setup();
    await reviewed(s);

    await s.service.handleMessage(message({ ts: '200.1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews again after a new push', async () => {
    const s = await setup();
    await reviewed(s);
    s.world.pr = { ...s.world.pr, headSha: '9'.repeat(40) };

    await s.service.handleMessage(message({ ts: '200.1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(2);
  });

  it('only accepts requests from allowed_requesters when configured', async () => {
    const s = await setup({
      configYaml:
        'slack: { watch_channels: [C0WATCH01], notify_channel: C0NOTIFY1, allowed_requesters: [U0TEAM001] }',
    });

    await s.service.handleMessage(message());
    await s.service.handleMessage(message({ user: 'U0TEAM001', ts: '300.1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('keeps Slack markup in error text inert', async () => {
    const s = await setup({
      review: () => Promise.reject(new Error('<!channel> see <https://evil.example|here>')),
    });

    await s.service.handleMessage(message());
    await s.service.idle();

    const reply = String(
      s.slack.of('postMessage').find((m) => String(m['text']).includes('Review failed'))?.['text'],
    );
    expect(reply).not.toContain('<!channel>');
    expect(reply).toContain('&lt;!channel&gt;');
  });

  it('ignores posts by ignored_requesters, e.g. your own', async () => {
    const s = await setup({ configYaml: 'slack: { ignored_requesters: [U0REQ0001] }' });

    await s.service.handleMessage(message());
    await s.service.handleMessage(message({ user: 'U0OTHER01', ts: '300.1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('lets ignored_requesters win over allowed_requesters', async () => {
    const s = await setup({
      configYaml: 'slack: { allowed_requesters: [U0REQ0001], ignored_requesters: [U0REQ0001] }',
    });

    await s.service.handleMessage(message());
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
  });

  it('reports a failed review in the thread of its start message, in the notify channel', async () => {
    const s = await setup({
      review: () => Promise.reject(new ReviewError('timeout', 'review timed out after 30 minutes')),
    });

    await s.service.handleMessage(message());
    await s.service.idle();

    const [start, reply] = s.slack.of('postMessage');
    expect(start?.['channel']).toBe('C0NOTIFY1');
    expect(reply).toMatchObject({ channel: 'C0NOTIFY1', threadTs: '1001.000' });
    expect(String(reply?.['text'])).toMatch(/Review failed:[\s\S]*timed out/);
    expect(s.slack.of('postMessage').some((m) => m['blocks'])).toBe(false);
    expect(s.slack.of('addReaction')).toEqual([]);
  });
});

describe('full findings in the notification thread', () => {
  const findings = [
    finding({ id: 'S1', title: 'Should one', body: `first line\n${'long '.repeat(200)}\nlast line` }),
    finding({ id: 'N1', severity: 'nit', title: 'Nit one' }),
  ];

  it('replies under the notification with every finding in full', async () => {
    const s = await setup({ findings });

    await reviewed(s);

    const posts = s.slack.of('postMessage');
    const noteIndex = posts.findIndex((m) => m['blocks'] && m['channel'] === 'C0NOTIFY1');
    const noteTs = `${1001 + noteIndex}.000`;
    const replies = posts.filter((m) => m['threadTs'] === noteTs);
    expect(replies.map((m) => m['text'])).toEqual([
      expect.stringMatching(/^#1 .*Should one/),
      expect.stringMatching(/^#2 .*Nit one/),
    ]);
    expect(JSON.stringify(replies[0])).toContain('last line');
  });

  it('keeps the review usable when the thread replies cannot be posted', async () => {
    const s = await setup({ findings });
    const original = s.slack.postMessage.bind(s.slack);
    s.slack.postMessage = (args) =>
      args.threadTs && args.blocks ? Promise.reject(new Error('rate limited')) : original(args);

    const value = await reviewed(s);

    expect((await s.store.get(idOf(value)))?.status).toBe('notified');
  });

  it('keeps posting the other findings when one reply is rejected', async () => {
    const s = await setup({ findings });
    const original = s.slack.postMessage.bind(s.slack);
    s.slack.postMessage = (args) =>
      args.threadTs && /Should one/.test(args.text)
        ? Promise.reject(new Error('invalid_blocks'))
        : original(args);

    await reviewed(s);

    expect(s.slack.of('postMessage').some((m) => /Nit one/.test(String(m['text'])))).toBe(true);
  });
});

describe('several PRs in one message', () => {
  const twoLinks = () => message({ text: `please review ${URL} and https://github.com/acme/api/pull/8` });

  it('reviews and notifies each PR separately', async () => {
    const s = await setup();

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(2);
    expect(s.slack.of('postMessage').filter((m) => m['channel'] === 'C0NOTIFY1' && m['blocks'])).toHaveLength(
      2,
    );
  });

  it('keeps 👀 until every PR is done, then shows one result', async () => {
    const s = await setup({ configYaml: REACTIONS_ON });

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    const onSource = s.slack.calls
      .filter((c) => c.method === 'addReaction' || c.method === 'removeReaction')
      .map((c) => `${c.method === 'addReaction' ? '+' : '-'}${String(c.args['name'])}`);
    expect(onSource).toEqual(['+eyes', '-eyes', '+white_check_mark']);
  });

  it('does not settle early when the first review fails before the next link is read', async () => {
    const s = await setup({
      review: () => Promise.reject(new Error('fails at once')),
      configYaml: REACTIONS_ON,
    });
    s.world.viewDelayMs = { 8: 50 }; // PR #8 is looked up slowly

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    const onSource = s.slack.calls
      .filter((c) => c.method === 'addReaction' || c.method === 'removeReaction')
      .map((c) => `${c.method === 'addReaction' ? '+' : '-'}${String(c.args['name'])}`);
    expect(onSource).toEqual(['+eyes', '-eyes', '+x']);
  });

  it('adds no reaction when every linked PR is skipped', async () => {
    const s = await setup();
    s.world.mergedNumbers = [7, 8];

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    expect(s.slack.of('addReaction')).toEqual([]);
  });

  it('shows ❌ when one link cannot even be looked up', async () => {
    const s = await setup({ configYaml: REACTIONS_ON });
    s.world.viewFails = [8];

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    expect(s.slack.of('addReaction').map((r) => r['name'])).toEqual(['eyes', 'x']);
    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('tells the owner in the notify channel when a link cannot be looked up', async () => {
    const s = await setup();
    s.world.viewFails = [8];

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    const notice = s.slack.of('postMessage').find((m) => /Could not start a review/.test(String(m['text'])));
    expect(notice?.['channel']).toBe('C0NOTIFY1');
  });

  it('shows ❌ (not ✅ and ❌) when one of the PRs fails', async () => {
    let n = 0;
    const s = await setup({
      configYaml: REACTIONS_ON,
      review: (_ref, _id, o) => {
        n += 1;
        if (n === 2) return Promise.reject(new Error('boom'));
        return Promise.resolve({
          pr: o.pr,
          headSha: o.pr.headSha,
          baseSha: BASE_SHA,
          result: { complete: true, summary: 's', findings: [] },
          classified: classify([]),
          costUsd: 0.1,
          numTurns: 1,
          permissionDenials: [],
        });
      },
    });

    await s.service.handleMessage(twoLinks());
    await s.service.idle();

    const added = s.slack.of('addReaction').map((r) => r['name']);
    expect(added).toEqual(['eyes', 'x']);
  });
});

describe('which PRs are reviewed', () => {
  const approval = (state: string, commit: string) =>
    JSON.stringify({ user: 'me', state, commit_id: commit, html_url: 'x', body: '' });

  async function linkPosted(s: Awaited<ReturnType<typeof setup>>) {
    await s.service.handleMessage(message());
    await s.service.idle();
  }

  it('skips draft PRs', async () => {
    const s = await setup({ pr: { isDraft: true } });

    await linkPosted(s);

    expect(s.review).not.toHaveBeenCalled();
  });

  it('reviews drafts when skip_drafts is off', async () => {
    const s = await setup({ pr: { isDraft: true }, configYaml: 'github: { skip_drafts: false }' });

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('skips a PR whose current head the owner already approved', async () => {
    const s = await setup();
    s.world.existingReviews = [approval('APPROVED', HEAD_SHA)];

    await linkPosted(s);

    expect(s.review).not.toHaveBeenCalled();
  });

  it('reviews again when the approval was for an earlier commit', async () => {
    const s = await setup();
    s.world.existingReviews = [approval('APPROVED', '9'.repeat(40))];

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  const APPROVED_SHA = '9'.repeat(40);
  const commit = (sha: string, parents: number) => ({ sha, parents });

  const file = (patch: string | null) => ({ filename: 'src/a.ts', status: 'modified', patch });
  const onlyMergesAfterApproval = (s: Awaited<ReturnType<typeof setup>>) => {
    s.world.existingReviews = [approval('APPROVED', APPROVED_SHA)];
    s.world.prCommits = [
      commit('a'.repeat(40), 1),
      commit(APPROVED_SHA, 1),
      commit('b'.repeat(40), 2),
      commit(HEAD_SHA, 2),
    ];
  };

  it('still skips when only base-branch merges came after the approval', async () => {
    const s = await setup();
    onlyMergesAfterApproval(s);
    // Same PR changes; only hunk positions moved because the base branch moved underneath.
    s.world.prFiles = {
      [APPROVED_SHA]: { files: [file('@@ -1,2 +1,3 @@\n a\n+b\n c')] },
      [HEAD_SHA]: { files: [file('@@ -10,2 +10,3 @@\n a\n+b\n c')] },
    };

    await linkPosted(s);

    expect(s.review).not.toHaveBeenCalled();
  });

  it('reviews when a merge commit carried a real change (e.g. a conflict resolution)', async () => {
    const s = await setup();
    onlyMergesAfterApproval(s);
    s.world.prFiles = {
      [APPROVED_SHA]: { files: [file('@@ -1,2 +1,3 @@\n a\n+b\n c')] },
      [HEAD_SHA]: { files: [file('@@ -1,2 +1,3 @@\n a\n+b2\n c')] },
    };

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews when the changes cannot be compared (binary file, or too many files)', async () => {
    for (const files of [
      { [APPROVED_SHA]: { files: [file(null)] }, [HEAD_SHA]: { files: [file(null)] } },
      { [APPROVED_SHA]: { n: 300, files: [] }, [HEAD_SHA]: { n: 300, files: [] } },
    ]) {
      const s = await setup();
      onlyMergesAfterApproval(s);
      s.world.prFiles = files;

      await linkPosted(s);

      expect(s.review).toHaveBeenCalledTimes(1);
    }
  });

  it('reviews when a real commit came after the approval', async () => {
    const s = await setup();
    s.world.existingReviews = [approval('APPROVED', APPROVED_SHA)];
    s.world.prCommits = [commit(APPROVED_SHA, 1), commit('c'.repeat(40), 1), commit(HEAD_SHA, 2)];

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews when the history was rewritten after the approval', async () => {
    const s = await setup();
    s.world.existingReviews = [approval('APPROVED', APPROVED_SHA)];
    s.world.prCommits = [commit('d'.repeat(40), 1), commit(HEAD_SHA, 2)]; // approved commit is gone

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews when the listed commits do not end at the current head', async () => {
    const s = await setup();
    s.world.existingReviews = [approval('APPROVED', APPROVED_SHA)];
    s.world.prCommits = [commit(APPROVED_SHA, 1), commit('e'.repeat(40), 2)]; // list truncated or stale

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('ignores messages matching ignore_message_patterns', async () => {
    const s = await setup({ configYaml: "slack: { ignore_message_patterns: ['マージします', 'release'] }" });

    await s.service.handleMessage(message({ text: `これマージします ${URL}` }));
    await s.service.handleMessage(message({ ts: '300.1', text: `Release today: <${URL}|#7>` }));
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
  });

  it('does not match ignore patterns against the links themselves', async () => {
    const s = await setup({ configYaml: "slack: { ignore_message_patterns: ['merge'] }" });

    await s.service.handleMessage(
      message({ text: 'please review https://github.com/acme/api/pull/7?merge=1' }),
    );
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('does not match ignore patterns against links written without a scheme', async () => {
    const s = await setup({ configYaml: "slack: { ignore_message_patterns: ['release'] }" });

    await s.service.handleMessage(message({ text: `please review ${URL} (see example.com/release/notes)` }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews a PR again once it is ready, after an earlier request was skipped', async () => {
    const s = await setup();
    s.world.mergedAfterViews = 2;
    await linkPosted(s);
    s.world.mergedAfterViews = Number.POSITIVE_INFINITY;

    await s.service.handleMessage(message({ ts: '300.1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('drops a review whose PR was merged while it waited, without ✅ or ❌', async () => {
    const s = await setup({ configYaml: REACTIONS_ON });
    s.world.mergedAfterViews = 2; // open when the link is read, merged when the review starts

    await linkPosted(s);

    expect(s.review).not.toHaveBeenCalled();
    expect(s.slack.of('addReaction').map((r) => r['name'])).toEqual(['eyes']);
    expect(s.slack.of('removeReaction').map((r) => r['name'])).toEqual(['eyes']);
    expect(s.slack.of('postMessage')).toEqual([]);
  });

  it('reviews when the owner later requested changes on the same head', async () => {
    const s = await setup();
    s.world.existingReviews = [approval('APPROVED', HEAD_SHA), approval('CHANGES_REQUESTED', HEAD_SHA)];

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it("ignores other people's approvals and the owner's plain comments", async () => {
    const s = await setup();
    s.world.existingReviews = [
      JSON.stringify({ user: 'alice', state: 'APPROVED', commit_id: HEAD_SHA, html_url: 'x', body: '' }),
      approval('COMMENTED', HEAD_SHA),
    ];

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews approved PRs when skip_approved_by_owner is off', async () => {
    const s = await setup({ configYaml: 'github: { skip_approved_by_owner: false }' });
    s.world.existingReviews = [approval('APPROVED', HEAD_SHA)];

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews anyway when existing approvals cannot be checked', async () => {
    const s = await setup();
    s.world.existingReviews = ['not json'];

    await linkPosted(s);

    expect(s.review).toHaveBeenCalledTimes(1);
  });
});

describe('concurrency', () => {
  it('reviews a PR once even when it is posted in two channels at the same moment', async () => {
    const s = await setup({ configYaml: 'slack: { watch_channels: [C0WATCH01, C0WATCH02] }' });

    await Promise.all([
      s.service.handleMessage(message()),
      s.service.handleMessage(message({ channel: 'C0WATCH02', ts: '900.1' })),
    ]);
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });
});

describe('duplicate results for one commit', () => {
  it('notifies once when two requests end up reviewing the same commit', async () => {
    const s = await setup();
    await reviewed(s);
    // A request for an older head whose checkout picked up the same, newer commit.
    const late = await s.store.create({
      pr: { owner: 'acme', repo: 'api', number: 7, url: URL, title: 't', author: 'alice' },
      requestedBy: 'U0REQ0001',
      source: { channel: 'C0WATCH01', ts: '5.5' },
      requestedHeadSha: '8'.repeat(40),
    });
    await s.service.resumeInterrupted();
    await s.service.idle();

    expect(s.slack.of('postMessage').filter((m) => m['channel'] === 'C0NOTIFY1' && m['blocks'])).toHaveLength(
      1,
    );
    expect((await s.store.get(late.id))?.status).toBe('dismissed');
  });
});

describe('handleAction', () => {
  it('rejects anyone but the owner', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: 'U0INTRUDER' });

    expect(s.apiCalls()).toHaveLength(0);
    expect(s.slack.of('postEphemeral')[0]?.['text']).toMatch(/Only <@U0OWNER01>/);
  });

  it('approves with LGTM when there are no findings', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    const payload = JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}');
    expect(payload).toEqual({
      commit_id: HEAD_SHA,
      event: 'APPROVE',
      body: `LGTM!! :+1:\n\n<!-- review-automator:${idOf(reviewId)} -->`,
      comments: [],
    });
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('posted');
    expect(String(s.slack.of('updateMessage')[0]?.['text'])).toMatch(/Posted approval/);
  });

  it('approves with inline comments for should_fix findings', async () => {
    const s = await setup({ findings: [finding({ file: 'src/a.ts', line: 2 })] });
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    const payload = JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}');
    expect(payload.event).toBe('APPROVE');
    expect(payload.body).toMatch(/^LGTM!! :\+1:\n確認したほうが良さそうな箇所のみコメントしました/);
    expect(payload.comments).toEqual([expect.objectContaining({ path: 'src/a.ts', line: 2, side: 'RIGHT' })]);
  });

  it('comments without approving when a must_fix exists', async () => {
    const s = await setup({
      findings: [finding({ severity: 'must_fix', verification: 'confirmed', line: 2 })],
    });
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}').event).toBe('COMMENT');
  });

  it('posts once even if the button is pressed twice', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);

    await Promise.all([
      s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER }),
      s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER }),
    ]);

    expect(s.apiCalls()).toHaveLength(1);
  });

  it('refuses to post when the PR moved on, and offers a re-review', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.pr = { ...s.world.pr, headSha: '9'.repeat(40) };

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('stale');
    expect(JSON.stringify(s.slack.of('updateMessage')[0])).toContain(ACTIONS.rereview);

    await s.service.handleAction({ actionId: ACTIONS.rereview, value: reviewId, userId: OWNER });
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(2);
  });

  it('does not post to a closed PR', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.pr = { ...s.world.pr, state: 'MERGED' };

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('dismissed');
  });

  it('refuses to post review text that looks like it contains a secret', async () => {
    const s = await setup({ findings: [finding({ line: 2, body: `leaked xoxb-${'1'.repeat(12)}-abc` })] });
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('notified');
    expect(s.slack.of('postEphemeral')[0]?.['text']).toMatch(/Slack token/);
  });

  it('does not approve when a must_fix could not be settled', async () => {
    const s = await setup({
      findings: [finding({ severity: 'must_fix', verification: 'uncertain', line: 2 })],
    });
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    const payload = JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}');
    expect(payload.event).toBe('COMMENT');
    expect(payload.comments).toEqual([]);
  });

  it('never posts twice when saving the posted state fails', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    const update = s.store.update.bind(s.store);
    vi.spyOn(s.store, 'update').mockImplementation((id, patch) =>
      patch.status === 'posted' ? Promise.reject(new Error('disk full')) : update(id, patch),
    );

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });
    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(1);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('posting');
  });

  it('falls back to the files API when the PR diff is too large', async () => {
    const s = await setup({ findings: [finding({ line: 2 })] });
    const reviewId = await reviewed(s);
    s.world.diffFails = true;

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    const payload = JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}');
    expect(payload.comments).toEqual([expect.objectContaining({ path: 'src/a.ts', line: 2 })]);
  });

  it('uses a neutral body, not LGTM, for a non-approving review with nothing to say', async () => {
    const s = await setup({ pr: { author: 'me' } });
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    const payload = JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}');
    expect(payload.event).toBe('COMMENT');
    expect(payload.body).not.toMatch(/LGTM/);
  });

  it('keeps the review stale and tells the owner when a re-review cannot start', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.pr = { ...s.world.pr, headSha: '9'.repeat(40) };
    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });
    s.world.pr = { ...s.world.pr, state: 'CLOSED' as const };
    vi.spyOn(s.store, 'create').mockRejectedValueOnce(new Error('disk full'));

    await s.service.handleAction({ actionId: ACTIONS.rereview, value: reviewId, userId: OWNER });

    expect((await s.store.get(idOf(reviewId)))?.status).toBe('stale');
    expect(s.slack.of('postEphemeral').at(-1)?.['text']).toMatch(/Could not start a new review/);
  });

  it('dismisses without posting', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.dismiss, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('dismissed');
  });

  it('lets the owner retry after a GitHub failure', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.apiFailures = 1;

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect((await s.store.get(idOf(reviewId)))?.status).toBe('notified');
    expect(s.slack.of('postEphemeral')[0]?.['text']).toMatch(/Could not post/);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect((await s.store.get(idOf(reviewId)))?.status).toBe('posted');
  });

  it('does not post twice when GitHub created the review but the response was lost', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    Object.assign(s.world, {
      apiFailures: 1,
      apiFailStderr: 'context deadline exceeded',
      apiFailCreates: true,
    });

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });
    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(1);
    expect((await s.store.get(idOf(reviewId)))?.posted?.url).toBe(`${URL}#lost`);
  });

  it('waits out a grace period before allowing a retry after an ambiguous failure', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    Object.assign(s.world, { apiFailures: 1, apiFailStderr: 'connection reset', apiFailCreates: false });
    const press = () =>
      s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    await press();
    await press(); // GitHub might still be creating the first one: no second POST yet
    expect(s.apiCalls()).toHaveLength(1);
    expect(s.slack.of('postEphemeral').at(-1)?.['text']).toMatch(/Still checking/);

    await s.store.update(idOf(reviewId), { postAttemptAt: new Date(Date.now() - 120_000).toISOString() });
    await press(); // grace period over and still absent: buttons are re-enabled
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('notified');

    await press();
    expect(s.apiCalls()).toHaveLength(2);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('posted');
  });

  it('refuses to post when the base branch was rewritten under the same name', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.mergeBase = '3'.repeat(40);

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('stale');
    expect(JSON.stringify(s.slack.of('updateMessage')[0])).toContain('rewritten base branch');
  });

  it('re-reviews after a retarget instead of finding its own stale record', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.pr = { ...s.world.pr, baseRef: 'release' };
    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    await s.service.handleAction({ actionId: ACTIONS.rereview, value: reviewId, userId: OWNER });
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(2);
  });

  it('refuses to post when the PR was retargeted to another base branch', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    s.world.pr = { ...s.world.pr, baseRef: 'release' };

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect((await s.store.get(idOf(reviewId)))?.status).toBe('stale');
    expect(JSON.stringify(s.slack.of('updateMessage')[0])).toContain('a new base branch');
  });

  it('ignores a button from an earlier notification after the review was re-run', async () => {
    const s = await setup();
    const oldValue = await reviewed(s);
    // A crash between sending the notification and saving it re-runs the review on restart.
    await s.store.update(idOf(oldValue), { status: 'running' });
    await s.service.resumeInterrupted();
    await s.service.idle();

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: oldValue, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect(s.slack.of('postEphemeral').at(-1)?.['text']).toMatch(/out of date/);
  });

  it('reports success even if updating the Slack message fails afterwards', async () => {
    const s = await setup();
    const reviewId = await reviewed(s);
    vi.spyOn(s.slack, 'updateMessage').mockRejectedValueOnce(new Error('slack down'));

    await s.service.handleAction({ actionId: ACTIONS.postReview, value: reviewId, userId: OWNER });

    expect((await s.store.get(idOf(reviewId)))?.status).toBe('posted');
    expect(s.slack.of('postEphemeral')).toEqual([]);
  });
});

describe('posting a selection of findings', () => {
  const mustFix = finding({
    id: 'M1',
    severity: 'must_fix',
    verification: 'confirmed',
    line: 2,
    title: 'Bad',
  });
  const should = finding({ id: 'S1', line: 2, title: 'Good' });
  const nit = finding({ id: 'N1', severity: 'nit', line: 2, title: 'Tiny' });
  const press = (
    s: Awaited<ReturnType<typeof setup>>,
    actionId: string,
    value: string,
    picks: readonly number[],
  ) => s.service.handleAction({ actionId, value, userId: OWNER, picks: new Map([[0, picks]]) });
  const payload = (s: Awaited<ReturnType<typeof setup>>) =>
    JSON.parse(s.apiCalls()[0]?.opts?.input ?? '{}') as {
      event: string;
      body: string;
      comments: { body: string }[];
    };

  it('approves once the owner unchecks the must_fix, and leaves it out of the review', async () => {
    const s = await setup({ findings: [mustFix, should] });
    const value = await reviewed(s);

    await press(s, ACTIONS.postSelectedApprove, value, [1]);

    const sent = payload(s);
    expect(sent.event).toBe('APPROVE');
    expect(sent.comments.map((c) => c.body)).toEqual([expect.stringContaining('Good')]);
    expect(JSON.stringify(sent)).not.toContain('Bad');
    expect(String(s.slack.of('updateMessage')[0]?.['text'])).toContain('1 of 2 findings');
  });

  it('refuses to approve while a must_fix is still checked', async () => {
    const s = await setup({ findings: [mustFix, should] });
    const value = await reviewed(s);

    await press(s, ACTIONS.postSelectedApprove, value, [0, 1]);

    expect(s.apiCalls()).toHaveLength(0);
    expect(String(s.slack.of('postEphemeral')[0]?.['text'])).toMatch(/must-fix/i);
    expect((await s.store.get(idOf(value)))?.status).toBe('notified');
  });

  it('posts checked nits as comments without approving', async () => {
    const s = await setup({ findings: [should, nit] });
    const value = await reviewed(s);

    await press(s, ACTIONS.postCommentsOnly, value, [1]);

    const sent = payload(s);
    expect(sent.event).toBe('COMMENT');
    expect(sent.comments.map((c) => c.body)).toEqual([expect.stringContaining('Tiny')]);
  });

  it('refuses to post comments when nothing is checked', async () => {
    const s = await setup({ findings: [should] });
    const value = await reviewed(s);

    await press(s, ACTIONS.postCommentsOnly, value, []);

    expect(s.apiCalls()).toHaveLength(0);
    expect(String(s.slack.of('postEphemeral')[0]?.['text'])).toMatch(/nothing is checked/);
  });

  it('refuses to post comments when Slack sent no checkboxes and nothing would be posted', async () => {
    const s = await setup({ findings: [nit] });
    const value = await reviewed(s);

    await s.service.handleAction({ actionId: ACTIONS.postCommentsOnly, value, userId: OWNER });

    expect(s.apiCalls()).toHaveLength(0);
    expect(String(s.slack.of('postEphemeral')[0]?.['text'])).toMatch(/nothing is checked/);
    expect((await s.store.get(idOf(value)))?.status).toBe('notified');
  });

  it('approves without comments when everything is unchecked', async () => {
    const s = await setup({ findings: [should] });
    const value = await reviewed(s);

    await press(s, ACTIONS.postSelectedApprove, value, []);

    const sent = payload(s);
    expect(sent.event).toBe('APPROVE');
    expect(sent.comments).toEqual([]);
    expect(sent.body).toMatch(/^LGTM!! :\+1:\n\n<!--/);
  });

  it('refuses to approve your own PR', async () => {
    const s = await setup({ findings: [should], pr: { author: 'me' } });
    const value = await reviewed(s);

    await press(s, ACTIONS.postSelectedApprove, value, [0]);

    expect(s.apiCalls()).toHaveLength(0);
    expect(String(s.slack.of('postEphemeral')[0]?.['text'])).toMatch(/own PR/);
  });
});

describe('resumeInterrupted', () => {
  async function stuckInPosting(s: Awaited<ReturnType<typeof setup>>) {
    const reviewId = await reviewed(s);
    await s.store.update(idOf(reviewId), { status: 'posting' });
    return reviewId;
  }

  it('marks a post interrupted after reaching GitHub as posted, so it cannot be posted again', async () => {
    const s = await setup();
    const reviewId = await stuckInPosting(s);
    s.world.existingReviews = [
      // A manual review by the owner on the same commit must not be mistaken for ours.
      JSON.stringify({ user: 'me', html_url: `${URL}#manual`, state: 'COMMENTED', body: 'looked at it' }),
      JSON.stringify({
        user: 'me',
        html_url: `${URL}#r9`,
        state: 'APPROVED',
        body: `LGTM\n\n<!-- review-automator:${idOf(reviewId)} -->`,
      }),
    ];

    await s.service.resumeInterrupted();

    const rec = await s.store.get(idOf(reviewId));
    expect(rec?.status).toBe('posted');
    expect(rec?.posted).toMatchObject({ url: `${URL}#r9`, event: 'APPROVE' });
  });

  it('re-enables the buttons for a post that never reached GitHub', async () => {
    const s = await setup();
    const reviewId = await stuckInPosting(s);
    s.world.existingReviews = [
      JSON.stringify({
        user: 'me',
        html_url: `${URL}#manual`,
        state: 'COMMENTED',
        body: 'my own manual review',
      }),
    ];

    await s.service.resumeInterrupted();

    expect((await s.store.get(idOf(reviewId)))?.status).toBe('notified');
  });

  it('replies in the start thread when a resumed review turns out to be unnecessary', async () => {
    const s = await setup();
    const rec = await s.store.create({
      pr: { owner: 'acme', repo: 'api', number: 7, url: URL, title: 't', author: 'alice' },
      requestedBy: 'U0REQ0001',
      source: { channel: 'C0WATCH01', ts: '1.1' },
      requestedHeadSha: HEAD_SHA,
    });
    await s.store.update(rec.id, { status: 'running', startNotice: { channel: 'C0NOTIFY1', ts: '9.9' } });
    s.world.mergedNumbers = [7];

    await s.service.resumeInterrupted();
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
    expect((await s.store.get(rec.id))?.status).toBe('skipped');
    const note = s.slack.of('postMessage').find((m) => m['thread_ts'] === '9.9' || m['threadTs'] === '9.9');
    expect(String(note?.['text'])).toMatch(/Stopped/);
  });

  it('re-runs reviews left running by a crash', async () => {
    const s = await setup();
    const rec = await s.store.create({
      pr: { owner: 'acme', repo: 'api', number: 7, url: URL, title: 't', author: 'alice' },
      requestedBy: 'U0REQ0001',
      source: { channel: 'C0WATCH01', ts: '1.1' },
      requestedHeadSha: HEAD_SHA,
    });
    await s.store.update(rec.id, { status: 'running' });

    await s.service.resumeInterrupted();
    await s.service.idle();

    expect((await s.store.get(rec.id))?.status).toBe('notified');
  });
});

describe('handleMention (forced review)', () => {
  const mention = (overrides = {}) => ({
    channel: 'C0WATCH01',
    ts: '500.1',
    user: OWNER,
    text: `<@U0BOT0001> ${URL}`,
    ...overrides,
  });
  const ephemerals = (s: Awaited<ReturnType<typeof setup>>) =>
    s.slack.of('postEphemeral').map((e) => String(e['text']));

  it('reviews a draft PR', async () => {
    const s = await setup({ pr: { isDraft: true } });

    await s.service.handleMention(mention());
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews a PR whose current head the owner already approved', async () => {
    const s = await setup();
    s.world.existingReviews = [
      JSON.stringify({ user: 'me', state: 'APPROVED', commit_id: HEAD_SHA, html_url: 'x', body: '' }),
    ];

    await s.service.handleMention(mention());
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('reviews an already reviewed head again and retires the earlier notification', async () => {
    const s = await setup();
    const oldValue = await reviewed(s);
    const oldNotification = (await s.store.get(idOf(oldValue)))?.notification;

    await s.service.handleMention(mention());
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(2);
    const old = await s.store.get(idOf(oldValue));
    expect(old?.status).toBe('dismissed');
    const retired = s.slack.of('updateMessage').find((u) => u['ts'] === oldNotification?.ts);
    expect(String(retired?.['text'])).toMatch(/Superseded by a forced re-review/);
    const records = await s.store.listForPr({ owner: 'acme', repo: 'api', number: 7 });
    const forced = records.find((r) => r.forced);
    expect(forced?.status).toBe('notified');
  });

  it('keeps the earlier notification when the forced one cannot be posted', async () => {
    const s = await setup();
    const oldValue = await reviewed(s);
    const postMessage = s.slack.postMessage.bind(s.slack);
    s.slack.postMessage = (args) =>
      args.blocks ? Promise.reject(new Error('slack down')) : postMessage(args);

    await s.service.handleMention(mention());
    await s.service.idle();

    expect((await s.store.get(idOf(oldValue)))?.status).toBe('notified');
    expect(s.slack.of('updateMessage')).toEqual([]);
  });

  it('does not retire the notification of a newer head', async () => {
    const s = await setup();
    const newer = '9'.repeat(40);
    const rec = await s.store.create({
      pr: { owner: 'acme', repo: 'api', number: 7, url: URL, title: 't', author: 'alice' },
      requestedBy: 'U0REQ0001',
      source: { channel: 'C0WATCH01', ts: '1.1' },
      requestedHeadSha: newer,
    });
    await s.store.update(rec.id, {
      status: 'notified',
      headSha: newer,
      notification: { channel: 'C0NOTIFY1', ts: '77.7' },
    });

    await s.service.handleMention(mention());
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
    expect((await s.store.get(rec.id))?.status).toBe('notified');
  });

  it('marks the start message of a forced review', async () => {
    const s = await setup();

    await s.service.handleMention(mention());
    await s.service.idle();

    expect(String(s.slack.of('postMessage')[0]?.['text'])).toMatch(/\(forced\)$/);
  });

  it('works for the owner even when listed in ignored_requesters, and despite ignore patterns', async () => {
    const s = await setup({
      configYaml: `slack: { ignored_requesters: [${OWNER}], ignore_message_patterns: ['release'] }`,
    });

    await s.service.handleMention(mention({ text: `<@U0BOT0001> release ${URL}` }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('lets allowed_requesters force a review', async () => {
    const s = await setup({ configYaml: 'slack: { allowed_requesters: [U0TEAM001] }' });

    await s.service.handleMention(mention({ user: 'U0TEAM001' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('refuses someone outside allowed_requesters, privately', async () => {
    const s = await setup({ configYaml: 'slack: { allowed_requesters: [U0TEAM001] }' });

    await s.service.handleMention(mention({ user: 'U0STRANGE' }));
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
    expect(s.slack.of('postEphemeral')).toEqual([
      expect.objectContaining({ channel: 'C0WATCH01', user: 'U0STRANGE' }),
    ]);
  });

  it('confirms privately to the requester and posts nothing in the channel', async () => {
    const s = await setup();

    await s.service.handleMention(mention());
    await s.service.idle();

    expect(ephemerals(s).join('\n')).toMatch(/Reviewing <https:\/\/github\.com\/acme\/api\/pull\/7\|/);
    expect(s.slack.of('postMessage').filter((m) => m['channel'] === 'C0WATCH01')).toEqual([]);
  });

  it('accepts a mention in the notify channel', async () => {
    const s = await setup();

    await s.service.handleMention(mention({ channel: 'C0NOTIFY1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('ignores a mention in an unwatched channel', async () => {
    const s = await setup();

    await s.service.handleMention(mention({ channel: 'C0OTHER01' }));
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
    expect(s.slack.of('postEphemeral')).toEqual([]);
  });

  it('does not review merged PRs or repositories outside allowed_repos, and says why', async () => {
    const s = await setup();
    s.world.mergedNumbers = [7];

    await s.service.handleMention(
      mention({ text: `<@U0BOT0001> ${URL} https://github.com/evil/repo/pull/1` }),
    );
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
    const text = ephemerals(s).join('\n');
    expect(text).toMatch(/PR is merged/);
    expect(text).toMatch(/allowed_repos/);
  });

  it('does not start a second review while one for the same head is running', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const s = await setup({
      review: async (_ref, _id, o) => {
        await gate;
        return {
          pr: o.pr,
          headSha: o.pr.headSha,
          baseSha: BASE_SHA,
          result: { complete: true, summary: 'sum', findings: [] },
          classified: classify([]),
          costUsd: 0.1,
          numTurns: 1,
          permissionDenials: [],
        };
      },
    });
    await s.service.handleMessage(message());
    await vi.waitFor(async () => {
      const recs = await s.store.listForPr({ owner: 'acme', repo: 'api', number: 7 });
      expect(recs[0]?.status).toBe('running');
    });

    await s.service.handleMention(mention());
    release();
    await s.service.idle();

    const recs = await s.store.listForPr({ owner: 'acme', repo: 'api', number: 7 });
    expect(recs).toHaveLength(1);
    expect(ephemerals(s).join('\n')).toMatch(/already being reviewed/);
  });

  it('uses the PR link of the thread parent when the mention has none', async () => {
    const s = await setup();
    s.slack.threadParents['400.1'] = `please review ${URL}`;

    await s.service.handleMention(mention({ text: '<@U0BOT0001> review this', threadTs: '400.1' }));
    await s.service.idle();

    expect(s.review).toHaveBeenCalledTimes(1);
  });

  it('says so when no PR link can be found', async () => {
    const s = await setup();

    await s.service.handleMention(mention({ text: '<@U0BOT0001> hello' }));
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
    expect(ephemerals(s).join('\n')).toMatch(/No PR link/);
  });

  it('keeps a forced review forced when it is resumed after a restart', async () => {
    const s = await setup({ pr: { isDraft: true } });
    const rec = await s.store.create({
      pr: { owner: 'acme', repo: 'api', number: 7, url: URL, title: 't', author: 'alice' },
      requestedBy: OWNER,
      source: { channel: 'C0WATCH01', ts: '1.1' },
      requestedHeadSha: HEAD_SHA,
      forced: true,
    });
    await s.store.update(rec.id, { status: 'running' });

    await s.service.resumeInterrupted();
    await s.service.idle();

    expect((await s.store.get(rec.id))?.status).toBe('notified');
  });
});

describe('handleMessage with a mention of the bot', () => {
  it('leaves the message to the mention handler, so it is not reviewed twice', async () => {
    const s = await setup();

    await s.service.handleMessage(message({ mentionsBot: true }));
    await s.service.idle();

    expect(s.review).not.toHaveBeenCalled();
  });
});

describe('usage limit', () => {
  const LIMIT_TEXT = "You've hit your session limit · resets 9:40pm (Asia/Tokyo)";
  const NOW = new Date('2026-11-27T09:48:00Z');
  const RESET = new Date('2026-11-27T12:40:00Z');
  const UNTIL_RESET_MS = RESET.getTime() - NOW.getTime();
  const MARGIN_MS = 2 * 60_000;
  const PR_REF = { owner: 'acme', repo: 'api', number: 7 };

  /** Stops at the usage limit `failures` times, then reviews normally. */
  function limitedReview(failures: number, retryAt?: Date) {
    let left = failures;
    return vi.fn<ReviewFn>((_ref, _id, o) => {
      if (left > 0) {
        left -= 1;
        return Promise.reject(new ReviewError('usage_limit', LIMIT_TEXT, { retryAt }));
      }
      return Promise.resolve<ReviewOutcome>({
        pr: o.pr,
        headSha: o.pr.headSha,
        baseSha: BASE_SHA,
        result: { complete: true, summary: 'sum', findings: [] },
        classified: classify([]),
        costUsd: 0.3,
        numTurns: 3,
        permissionDenials: [],
      });
    });
  }

  function freezeClock(): void {
    vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('parks the review and runs it again once the limit has reset', async () => {
    freezeClock();
    const review = limitedReview(1, RESET);
    const s = await setup({ review });

    await s.service.handleMessage(message());
    await s.service.idle();

    const [parked] = await s.store.listForPr(PR_REF);
    expect(parked).toMatchObject({ status: 'queued', attempts: 1 });
    expect(Date.parse(parked?.retryAt ?? '')).toBeGreaterThanOrEqual(RESET.getTime());
    const note = s.slack.of('postMessage').at(-1);
    expect(note).toMatchObject({ channel: 'C0NOTIFY1', threadTs: '1001.000' });
    expect(String(note?.['text'])).toMatch(/usage limit[\s\S]*session limit/i);
    expect(review).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(UNTIL_RESET_MS + MARGIN_MS);
    await s.service.idle();

    expect(review).toHaveBeenCalledTimes(2);
    expect((await s.store.get(parked?.id ?? ''))?.status).toBe('notified');
    const topLevel = s.slack.of('postMessage').filter((m) => !m['threadTs'] && !m['blocks']);
    expect(topLevel).toHaveLength(1);
  });

  it('holds back other reviews until the limit has reset, then retries the parked one first', async () => {
    freezeClock();
    const review = limitedReview(1, RESET);
    const s = await setup({ review });
    await s.service.handleMessage(message());
    await s.service.idle();

    await s.service.handleMessage(message({ ts: '100.2', text: 'and https://github.com/acme/api/pull/8' }));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(review).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(UNTIL_RESET_MS + MARGIN_MS);
    await s.service.idle();

    expect(review.mock.calls.map(([ref]) => ref.number)).toEqual([7, 7, 8]);
  });

  it('waits a default time when the limit did not say when it resets', async () => {
    freezeClock();
    const review = limitedReview(1);
    const s = await setup({ review });
    await s.service.handleMessage(message());
    await s.service.idle();

    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(review).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await s.service.idle();
    expect(review).toHaveBeenCalledTimes(2);
  });

  it('gives up when the third run stops at the limit too', async () => {
    freezeClock();
    const review = limitedReview(3, RESET);
    const s = await setup({ review });
    await s.service.handleMessage(message());
    await s.service.idle();

    await vi.advanceTimersByTimeAsync(UNTIL_RESET_MS + MARGIN_MS);
    await s.service.idle();
    await vi.advanceTimersByTimeAsync(MARGIN_MS);
    await s.service.idle();

    expect(review).toHaveBeenCalledTimes(3);
    const [rec] = await s.store.listForPr(PR_REF);
    expect(rec).toMatchObject({ status: 'failed', error: LIMIT_TEXT });
    expect(String(s.slack.of('postMessage').at(-1)?.['text'])).toMatch(/Review failed:[\s\S]*session limit/);
  });

  describe('when the limit does not say when it resets', () => {
    const HALF_HOUR_STEP_MS = 35 * 60_000;

    async function waitThrough(s: Awaited<ReturnType<typeof setup>>, steps: number): Promise<void> {
      for (let i = 0; i < steps; i += 1) {
        await vi.advanceTimersByTimeAsync(HALF_HOUR_STEP_MS);
        await s.service.idle();
      }
    }

    it('keeps trying through a limit that takes hours to reset', async () => {
      freezeClock();
      // As on 2026-11-27: the limit was hit at 18:48 and reset at 21:40, about six tries later.
      const review = limitedReview(6);
      const s = await setup({ review });
      await s.service.handleMessage(message());
      await s.service.idle();

      await waitThrough(s, 6);

      expect(review).toHaveBeenCalledTimes(7);
      const [rec] = await s.store.listForPr(PR_REF);
      expect(rec?.status).toBe('notified');
    });

    it('gives up once it has waited about as long as a limit can last', async () => {
      freezeClock();
      const review = limitedReview(100);
      const s = await setup({ review });
      await s.service.handleMessage(message());
      await s.service.idle();

      await waitThrough(s, 20);

      expect(review).toHaveBeenCalledTimes(12);
      const [rec] = await s.store.listForPr(PR_REF);
      expect(rec).toMatchObject({ status: 'failed', error: LIMIT_TEXT });
    });
  });

  it('fails at once when the limit resets too far away to wait for', async () => {
    freezeClock();
    const nextWeek = new Date(NOW.getTime() + 3 * 24 * 60 * 60_000);
    const review = limitedReview(1, nextWeek);
    const s = await setup({ review });

    await s.service.handleMessage(message());
    await s.service.idle();

    const [rec] = await s.store.listForPr(PR_REF);
    expect(rec?.status).toBe('failed');
    expect(String(s.slack.of('postMessage').at(-1)?.['text'])).toMatch(/Review failed:/);
  });

  it('keeps waiting for the reset after a restart', async () => {
    freezeClock();
    const review = limitedReview(0);
    const s = await setup({ review });
    const rec = await s.store.create({
      pr: { ...PR_REF, url: URL, title: 't', author: 'alice' },
      requestedBy: 'U0REQ0001',
      source: { channel: 'C0WATCH01', ts: '1.1' },
      requestedHeadSha: HEAD_SHA,
    });
    await s.store.update(rec.id, {
      retryAt: RESET.toISOString(),
      attempts: 1,
      startNotice: { channel: 'C0NOTIFY1', ts: '9.9' },
    });

    await s.service.resumeInterrupted();
    // Nothing is queued while the review waits, so this returns without running it.
    await s.service.idle();

    expect(review).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(UNTIL_RESET_MS + MARGIN_MS);
    await s.service.idle();

    expect(review).toHaveBeenCalledTimes(1);
    expect((await s.store.get(rec.id))?.status).toBe('notified');
    // It already had a start message before the restart; the retry must not announce itself again.
    expect(s.slack.of('postMessage').filter((m) => !m['threadTs'] && !m['blocks'])).toEqual([]);
  });

  it('leaves a parked review queued on shutdown instead of running it', async () => {
    freezeClock();
    const review = limitedReview(1, RESET);
    const s = await setup({ review });
    await s.service.handleMessage(message());
    await s.service.idle();

    await s.service.shutdown();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(UNTIL_RESET_MS + MARGIN_MS);

    expect(review).toHaveBeenCalledTimes(1);
    const [rec] = await s.store.listForPr(PR_REF);
    expect(rec?.status).toBe('queued');
  });
});
