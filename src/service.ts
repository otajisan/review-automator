import { randomBytes } from 'node:crypto';
import PQueue from 'p-queue';
import type { Config } from './config/schema.js';
import { parseCommentableLines } from './github/diff.js';
import type { Gh } from './github/gh.js';
import {
  buildReviewPayload,
  findPostedReview,
  isDefiniteRejection,
  postReview,
  reviewMarker,
  type ReviewEvent,
  type ReviewPayload,
} from './github/post-review.js';
import {
  extractPrRefs,
  fetchPr,
  fetchDiffForComments,
  isRepoAllowed,
  prSlug,
  prUrl,
  type PrInfo,
  fetchMergeBase,
  ownerApprovedHead,
  type PrRef,
} from './github/pr.js';
import { errorMessage, ReviewError } from './lib/errors.js';
import { createKeyedLock } from './lib/keyed-lock.js';
import { findSecretLike } from './lib/secrets.js';
import type { Logger } from './lib/logger.js';
import {
  decideEvent,
  numberFindings,
  planReview,
  selectFindings,
  type ApproveBlocker,
  type Classified,
  type Picks,
  type PostMode,
} from './review/decision.js';
import type { ReviewOutcome } from './review/run-review.js';
import {
  ACTIONS,
  escapeMrkdwn,
  prMention,
  startedText,
  notificationBlocks,
  notificationText,
  postedOutcome,
  resolvedBlocks,
  staleBlocks,
  type Verdict,
} from './slack/blocks.js';
import { findingThreadMessages } from './slack/finding-thread.js';
import type { SlackPort } from './slack/port.js';
import type { ReviewRecord, ReviewStore, SlackLocation } from './store/reviews.js';

export type ReviewFn = (
  ref: PrRef,
  reviewId: string,
  opts: { pr: PrInfo; signal: AbortSignal },
) => Promise<ReviewOutcome>;

export interface ServiceDeps {
  readonly config: Config;
  readonly slack: SlackPort;
  readonly gh: Gh;
  readonly store: ReviewStore;
  readonly review: ReviewFn;
  readonly logger: Logger;
}

export interface IncomingMessage {
  readonly channel: string;
  readonly ts: string;
  readonly user?: string;
  readonly text?: string;
  readonly subtype?: string;
  readonly botId?: string;
  readonly threadTs?: string;
  /** The message mentions the bot; such messages are handled by `handleMention` only. */
  readonly mentionsBot?: boolean;
}

export interface IncomingAction {
  readonly actionId: string;
  /** Button value: `<reviewId>:<notificationNonce>`. */
  readonly value: string;
  readonly userId: string;
  readonly channel?: string;
  /** The finding checkboxes when the button was pressed; absent on older notifications. */
  readonly picks?: Picks;
}

export interface Service {
  handleMessage(msg: IncomingMessage): Promise<void>;
  /** "@review-automator <PR link>": reviews the PR even if it would normally be skipped. */
  handleMention(msg: IncomingMessage): Promise<void>;
  handleAction(action: IncomingAction): Promise<void>;
  /** Re-queues reviews left unfinished by a crash or restart. */
  resumeInterrupted(): Promise<void>;
  /** Stops running reviews (they resume on next start) and waits for the queue to settle. */
  shutdown(): Promise<void>;
  /** Resolves when no review is queued or running. */
  idle(): Promise<void>;
}

const REACTION = { working: 'eyes', done: 'white_check_mark', failed: 'x' } as const;
/** Statuses of a record whose result is (or was) in front of the owner. */
const LIVE_RESULT = new Set<ReviewRecord['status']>(['notified', 'posting', 'posted']);
/** A forced review does not start next to these: the same head is being reviewed or posted right now. */
const IN_PROGRESS = new Set<ReviewRecord['status']>(['queued', 'running', 'posting']);
const MAX_ERROR_CHARS = 500;
/** Ignore patterns only look at the start of a message; announcements are short. */
const MAX_PATTERN_INPUT = 4000;
/** How long a review waits for its "started" message before going ahead without it. */
const START_NOTICE_WAIT_MS = 15_000;
/** How long a POST with an unknown outcome is given to show up on GitHub before a retry is allowed. */
const POST_RECONCILE_GRACE_MS = 60_000;
/** Runs of one review that may stop at the Claude usage limit before it is reported as failed. */
const USAGE_LIMIT_MAX_RUNS = 3;
/** A reset further away than this (e.g. a weekly limit) is not waited for. */
const USAGE_LIMIT_MAX_WAIT_MS = 6 * 60 * 60_000;
/** How long to wait when the session did not say when the limit resets. */
const USAGE_LIMIT_FALLBACK_WAIT_MS = 30 * 60_000;
/**
 * Runs allowed when the reset time is unknown: enough short waits to outlast a five-hour limit.
 * A run that stops at the limit costs nothing, so trying more often is cheap.
 */
const USAGE_LIMIT_MAX_RUNS_UNKNOWN_RESET = USAGE_LIMIT_MAX_WAIT_MS / USAGE_LIMIT_FALLBACK_WAIT_MS;
/** Added to the reset time, so the retry does not race the reset itself. */
const USAGE_LIMIT_MARGIN_MS = 60_000;
/** A review coming back from a usage limit goes ahead of requests that arrived while it waited. */
const RETRY_PRIORITY = 1;

/** Reviews stopped by the Claude usage limit; the whole queue is paused until `until`. */
interface UsagePause {
  readonly until: number;
  readonly reviewIds: readonly string[];
  readonly timer: NodeJS.Timeout;
}

/** A time Slack shows in the reader's own time zone; the ISO text is what plain clients see. */
function slackTime(epochMs: number): string {
  return `<!date^${Math.floor(epochMs / 1000)}^{time}|${new Date(epochMs).toISOString()}>`;
}

/** Error text can carry git/gh output; keep it short and inert in Slack. */
function slackError(message: string): string {
  const short = message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message;
  return `\`\`\`${escapeMrkdwn(short.replace(/`/g, "'"))}\`\`\``;
}
// Ordinary posts, posts with attachments, and thread replies also sent to the channel.
const HANDLED_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast']);

function isOwnPr(config: Config, pr: { author: string }): boolean {
  return pr.author.toLowerCase() === config.owner.github_login.toLowerCase();
}

function verdictOf(blocker: ReturnType<typeof decideEvent>['blocker']): Verdict {
  if (blocker === 'own_pr') return 'own_pr';
  if (blocker === 'must_fix') return 'must_fix';
  if (blocker === 'unresolved') return 'unresolved';
  return 'approve';
}

/** Consecutive failed thread replies after which Slack is assumed to be unavailable. */
const MAX_THREAD_FAILURES = 2;

/** What a button asks for: how to post, and the findings the owner left checked. */
interface PostChoice {
  readonly mode: PostMode;
  readonly picks?: Picks | undefined;
  /** "Post selected & Approve": approve or post nothing, never fall back to a plain comment. */
  readonly approveOnly?: boolean;
}

interface PostRequest {
  readonly mode: PostMode;
  readonly classified: Classified;
}

type PostedCounts = NonNullable<NonNullable<ReviewRecord['posted']>['findings']>;

const APPROVAL_REFUSED: Record<ApproveBlocker, string> = {
  must_fix: 'a must-fix finding is still checked. Uncheck it to approve, or use *Post selected*.',
  unresolved:
    'a possible must-fix the verifier could not settle blocks approval. If you have ruled it out, approve on GitHub yourself.',
  own_pr: 'GitHub does not allow approving your own PR. Use *Post selected*.',
  comments_only: 'this button only approves.',
};

/** How many of the findings offered in Slack were posted; omitted when there were none to choose from. */
function findingCounts(rec: ReviewRecord, classified: Classified): PostedCounts | undefined {
  const total = numberFindings(rec.result?.findings ?? []).length;
  return total > 0 ? { posted: classified.postable.length, total } : undefined;
}

/** What happened to one PR link of a request. */
type LinkResult = { readonly ref: PrRef } & (
  | { readonly kind: 'started' | 'not_allowed' | 'failed' }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'not_started'; readonly status: ReviewRecord['status'] }
);

/** One line of the private reply to a forced review request. */
function linkResultText(result: LinkResult, notifyChannel: string): string {
  const pr = `<${prUrl(result.ref)}|${escapeMrkdwn(prSlug(result.ref))}>`;
  switch (result.kind) {
    case 'started':
      return `:mag: Reviewing ${pr} (forced). The result will be in <#${notifyChannel}>.`;
    case 'not_started':
      return `:hourglass_flowing_sand: ${pr} is already being reviewed or posted (status: ${result.status}).`;
    case 'skipped':
      return `:information_source: Not reviewing ${pr}: ${escapeMrkdwn(result.reason)}.`;
    case 'not_allowed':
      return `:no_entry: Not reviewing ${pr}: the repository is not in allowed_repos.`;
    case 'failed':
      return `:x: Could not start a review of ${pr}; see <#${notifyChannel}>.`;
  }
}

export function createService(deps: ServiceDeps): Service {
  const { config, slack, gh, store, logger } = deps;
  const queue = new PQueue({ concurrency: config.review.concurrency });
  const shutdownController = new AbortController();
  const withPrLock = createKeyedLock();
  /** Posts in progress, so shutdown can let them finish instead of leaving them half-recorded. */
  const inflightPosts = new Set<Promise<void>>();
  const inflightIds = new Set<string>();
  const track = (id: string, work: Promise<void>): Promise<void> => {
    inflightPosts.add(work);
    inflightIds.add(id);
    return work.finally(() => {
      inflightPosts.delete(work);
      inflightIds.delete(id);
    });
  };

  const diffFor = (ref: PrRef): Promise<string> =>
    fetchDiffForComments(gh, ref, (step, err) =>
      logger.warn({ pr: prSlug(ref), step, err: errorMessage(err) }, 'PR diff unavailable; falling back'),
    );

  const ignorePatterns = config.slack.ignore_message_patterns.map((p) => new RegExp(p, 'i'));

  /**
   * Announcements such as "merging this" are not review requests. Links are removed first so that
   * a repository or branch name inside a URL (".../merge-tool/pull/1") cannot match by accident.
   */
  function matchesIgnoredPattern(text: string): boolean {
    if (ignorePatterns.length === 0) return false;
    const withoutLinks = text
      .slice(0, MAX_PATTERN_INPUT)
      .replace(/<[^>]*>/g, ' ') // Slack-formatted links: <https://...|label>
      .replace(/\S*:\/\/\S+/g, ' ') // anything with a scheme
      .replace(/\b[\w-]+(?:\.[\w-]+)+\/\S*/g, ' '); // host/path without a scheme: github.com/acme/release-tool
    return ignorePatterns.some((re) => re.test(withoutLinks));
  }

  /** Who may force a review: the owner, and allowed_requesters (anyone when that list is empty). */
  function canForce(user: string): boolean {
    const allowed = config.slack.allowed_requesters;
    return user === config.owner.slack_user_id || allowed.length === 0 || allowed.includes(user);
  }

  /** PR links in a mention, or else in the message whose thread the mention is in. */
  async function mentionedPrs(msg: IncomingMessage): Promise<PrRef[]> {
    const own = extractPrRefs(msg.text ?? '');
    if (own.length > 0 || !msg.threadTs || msg.threadTs === msg.ts) return own;
    const parent = await slack
      .threadParentText({ channel: msg.channel, threadTs: msg.threadTs })
      .catch((err: unknown) => {
        logger.warn({ err: errorMessage(err) }, 'could not read the thread of a mention');
        return undefined;
      });
    return extractPrRefs(parent ?? '');
  }

  /** Why a linked PR should not be reviewed, or null if it should. Forced: only closed PRs are skipped. */
  async function skipReason(pr: PrInfo, force = false): Promise<string | null> {
    if (pr.state !== 'OPEN') return `PR is ${pr.state.toLowerCase()}`;
    if (force) return null;
    if (config.github.skip_drafts && pr.isDraft) return 'PR is a draft';
    if (config.github.skip_approved_by_owner) {
      try {
        if (await ownerApprovedHead(gh, pr, config.owner.github_login, pr.headSha)) {
          return 'owner already approved the current head';
        }
      } catch (err) {
        // Reviewing needlessly only costs money; skipping wrongly would miss a review.
        logger.warn(
          { pr: prSlug(pr), err: errorMessage(err) },
          'could not check existing approvals; reviewing anyway',
        );
      }
    }
    return null;
  }

  /**
   * One Slack message can link several PRs. Its reactions describe the message as a whole: 👀 from
   * the first review started until the last one ends, then ✅ if all succeeded, otherwise ❌.
   * `reading` stays true while the message's links are still being started, so a review that
   * finishes quickly cannot settle the reaction before its siblings are registered.
   */
  interface SourceState {
    readonly pending: number;
    readonly failed: boolean;
    /** At least one review of this message produced a result. */
    readonly succeeded: boolean;
    readonly reading: boolean;
    readonly eyes: boolean;
  }
  /** How one review of a message ended. `skipped`: dropped before reviewing (e.g. merged meanwhile). */
  type ReviewEnd = 'ok' | 'failed' | 'skipped';
  const sourceProgress = new Map<string, SourceState>();
  const sourceKey = (loc: SlackLocation): string => `${loc.channel}:${loc.ts}`;
  const IDLE: SourceState = { pending: 0, failed: false, succeeded: false, reading: false, eyes: false };

  /** Puts the final reaction once nothing is running or still being read. */
  async function settle(loc: SlackLocation, state: SourceState): Promise<void> {
    if (state.pending > 0 || state.reading) {
      sourceProgress.set(sourceKey(loc), state);
      return;
    }
    sourceProgress.delete(sourceKey(loc));
    const remove = state.eyes ? REACTION.working : undefined;
    if (state.failed) await react(loc, REACTION.failed, remove);
    else if (state.succeeded) await react(loc, REACTION.done, remove);
    // Everything skipped (e.g. merged while queued): take 👀 off and claim nothing.
    else if (remove && config.slack.react_to_requests)
      await slack.removeReaction({ ...loc, name: remove }).catch(() => undefined);
  }

  async function sourceStarted(loc: SlackLocation): Promise<void> {
    const state = sourceProgress.get(sourceKey(loc)) ?? IDLE;
    sourceProgress.set(sourceKey(loc), { ...state, pending: state.pending + 1, eyes: true });
    if (!state.eyes) await react(loc, REACTION.working);
  }

  async function sourceFinished(loc: SlackLocation, end: ReviewEnd): Promise<void> {
    const state = sourceProgress.get(sourceKey(loc)) ?? {
      // Started before a restart: nothing to aggregate with, so this review settles alone.
      ...IDLE,
      pending: 1,
      eyes: true,
    };
    await settle(loc, {
      ...state,
      pending: state.pending - 1,
      failed: state.failed || end === 'failed',
      succeeded: state.succeeded || end === 'ok',
    });
  }

  /**
   * Starts a review for every eligible PR linked in one message; reactions settle once at the end.
   * Returns what happened to each link, for telling the requester of a forced review.
   */
  async function startLinkedReviews(
    refs: readonly PrRef[],
    user: string,
    source: SlackLocation,
    force = false,
  ): Promise<LinkResult[]> {
    sourceProgress.set(sourceKey(source), { ...IDLE, reading: true });
    let linkFailed = false;
    const results: LinkResult[] = [];
    try {
      for (const ref of refs) {
        if (!isRepoAllowed(ref, config.github.allowed_repos)) {
          logger.debug({ pr: prSlug(ref) }, 'repository not in allowed_repos; ignoring');
          results.push({ ref, kind: 'not_allowed' });
          continue;
        }
        try {
          const pr = await fetchPr(gh, ref);
          const skip = await skipReason(pr, force);
          if (skip) {
            logger.info({ pr: prSlug(ref), reason: skip }, 'not reviewing this PR');
            results.push({ ref, kind: 'skipped', reason: skip });
            continue;
          }
          const started = await startReview(pr, user, source, force);
          results.push(
            started.started
              ? { ref, kind: 'started' }
              : { ref, kind: 'not_started', status: started.existing.status },
          );
        } catch (err) {
          logger.warn({ pr: prSlug(ref), err: errorMessage(err) }, 'could not start review');
          linkFailed = true;
          results.push({ ref, kind: 'failed' });
          // With reactions off this is the only trace of the request, so tell the owner.
          await slack
            .postMessage({
              channel: config.slack.notify_channel,
              text: `:x: Could not start a review of <${prUrl(ref)}|${escapeMrkdwn(prSlug(ref))}>:\n${slackError(errorMessage(err))}`,
            })
            .catch(() => undefined);
        }
      }
    } finally {
      const state = sourceProgress.get(sourceKey(source)) ?? IDLE;
      await settle(source, { ...state, reading: false, failed: state.failed || linkFailed });
    }
    return results;
  }

  /** Slack hiccups must never fail a review, so reactions are best effort. */
  const react = async (loc: SlackLocation, add: string, remove?: string): Promise<void> => {
    if (!config.slack.react_to_requests) return;
    try {
      if (remove) await slack.removeReaction({ ...loc, name: remove }).catch(() => undefined);
      await slack.addReaction({ ...loc, name: add });
    } catch (err) {
      logger.debug({ err: errorMessage(err) }, 'reaction failed');
    }
  };

  type StartResult =
    { readonly started: true } | { readonly started: false; readonly existing: ReviewRecord };

  async function startReview(
    pr: PrInfo,
    requestedBy: string,
    source: SlackLocation,
    force = false,
  ): Promise<StartResult> {
    // Bolt handles events concurrently; without the lock the same PR posted twice at once is reviewed twice.
    return withPrLock(prSlug(pr).toLowerCase(), () => startReviewLocked(pr, requestedBy, source, force));
  }

  /** The review that stops a new one for this head: any live one, or (forced) one still in progress. */
  async function blockingReview(pr: PrInfo, force: boolean): Promise<ReviewRecord | undefined> {
    if (!force) return store.findForHead(pr, pr.headSha);
    const records = await store.listForPr(pr);
    return records.find(
      (r) => (r.requestedHeadSha === pr.headSha || r.headSha === pr.headSha) && IN_PROGRESS.has(r.status),
    );
  }

  async function startReviewLocked(
    pr: PrInfo,
    requestedBy: string,
    source: SlackLocation,
    force: boolean,
  ): Promise<StartResult> {
    const existing = await blockingReview(pr, force);
    if (existing) {
      logger.info({ pr: prSlug(pr), reviewId: existing.id }, 'this head was already reviewed; skipping');
      return { started: false, existing };
    }
    const rec = await store.create({
      pr: {
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        url: pr.url,
        title: pr.title,
        author: pr.author,
      },
      requestedBy,
      source,
      requestedHeadSha: pr.headSha,
      ...(force ? { forced: true } : {}),
    });
    await sourceStarted(source);
    void queue.add(() => processReview(rec.id, pr));
    return { started: true };
  }

  async function notify(reviewed: ReviewRecord, outcome: ReviewOutcome): Promise<SlackLocation> {
    // Persist the nonce before the message exists, so its buttons can never outlive this result.
    const rec = await store.update(reviewed.id, { notificationNonce: randomBytes(6).toString('hex') });
    const commentable = parseCommentableLines(await diffFor(rec.pr));
    const own = isOwnPr(config, outcome.pr);
    const plan = planReview({
      classified: outcome.classified,
      commentable,
      isOwnPr: own,
      mode: 'review',
      post: config.post,
    });
    const { blocker } = decideEvent(outcome.classified, {
      isOwnPr: own,
      mode: 'review',
      severityOnFindings: config.post.severity_on_findings,
    });
    const sourceLink = await slack.permalink(rec.source).catch(() => undefined);
    const posted = await slack.postMessage({
      channel: config.slack.notify_channel,
      text: notificationText(rec, config.owner.slack_user_id),
      blocks: notificationBlocks(rec, {
        ownerUserId: config.owner.slack_user_id,
        classified: outcome.classified,
        verdict: verdictOf(blocker),
        severityOnFindings: config.post.severity_on_findings,
        inlineCount: plan.comments.length,
        ...(sourceLink ? { sourceLink } : {}),
      }),
    });
    return { channel: config.slack.notify_channel, ts: posted.ts };
  }

  /** Tells the owner a review is under way. Best effort: a Slack hiccup must not stop the review. */
  async function announceStart(reviewId: string): Promise<void> {
    const rec = await store.get(reviewId);
    if (!rec) return;
    const posting = slack
      .postMessage({
        channel: config.slack.notify_channel,
        text: startedText(rec, config.slack.started_message),
      })
      .then(async (posted) => {
        await store.update(reviewId, {
          startNotice: { channel: config.slack.notify_channel, ts: posted.ts },
        });
      })
      .catch((err: unknown) =>
        logger.warn({ reviewId, err: errorMessage(err) }, 'could not post the start message'),
      );
    // During a Slack outage the client keeps retrying; the review does not wait for that.
    let timer: NodeJS.Timeout | undefined;
    const giveUp = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, START_NOTICE_WAIT_MS);
    });
    await Promise.race([posting, giveUp]);
    clearTimeout(timer);
  }

  /** Each finding in full, under the notification. Best effort: the buttons work without it. */
  async function postFindingThread(rec: ReviewRecord): Promise<void> {
    if (!rec.notification || !rec.result) return;
    const { channel, ts } = rec.notification;
    let failuresInARow = 0;
    // One at a time, so the numbered findings read top to bottom.
    for (const msg of findingThreadMessages(rec.result.findings)) {
      try {
        await slack.postMessage({ channel, threadTs: ts, text: msg.text, blocks: msg.blocks });
        failuresInARow = 0;
      } catch (err) {
        // One rejected message must not hide the rest; Slack being down should not be waited out.
        failuresInARow += 1;
        logger.warn({ reviewId: rec.id, err: errorMessage(err) }, 'could not post a finding to the thread');
        if (failuresInARow >= MAX_THREAD_FAILURES) return;
      }
    }
  }

  /** A follow-up about a review, in the thread of its start message (or the notify channel). */
  async function threadNote(reviewId: string, text: string): Promise<void> {
    const rec = await store.get(reviewId);
    await slack
      .postMessage({
        channel: config.slack.notify_channel,
        text: rec ? `${prMention(rec)}: ${text}` : text,
        ...(rec?.startNotice ? { threadTs: rec.startNotice.ts } : {}),
      })
      .catch((err: unknown) => logger.warn({ reviewId, err: errorMessage(err) }, 'could not post to Slack'));
  }

  let usagePause: UsagePause | undefined;

  function resumeAfterUsageLimit(): void {
    const parked = usagePause?.reviewIds ?? [];
    usagePause = undefined;
    if (shutdownController.signal.aborted) return;
    logger.info({ reviews: parked.length }, 'usage limit wait is over; resuming reviews');
    // Queued before the queue starts again, or a request that arrived meanwhile would run first.
    for (const id of parked) void queue.add(() => processReview(id), { priority: RETRY_PRIORITY });
    queue.start();
  }

  /** Holds every review back until `until`: one started before then would stop at the same limit. */
  function parkUntil(reviewId: string, until: number): void {
    const resumeAt = Math.max(until, usagePause?.until ?? 0);
    if (usagePause) clearTimeout(usagePause.timer);
    queue.pause();
    usagePause = {
      until: resumeAt,
      reviewIds: [...(usagePause?.reviewIds ?? []), reviewId],
      timer: setTimeout(resumeAfterUsageLimit, Math.max(0, resumeAt - Date.now())),
    };
  }

  /**
   * Puts a review that stopped at the usage limit back in the queue, to run once the limit resets.
   * Returns false when waiting is pointless (it keeps stopping, or the reset is too far away), and
   * the review is then reported as failed like any other.
   */
  async function waitOutUsageLimit(rec: ReviewRecord, err: ReviewError, log: Logger): Promise<boolean> {
    const attempts = (rec.attempts ?? 0) + 1;
    const now = Date.now();
    const reset = err.retryAt?.getTime() ?? now + USAGE_LIMIT_FALLBACK_WAIT_MS;
    const retryAt = Math.max(reset, now) + USAGE_LIMIT_MARGIN_MS;
    const maxRuns = err.retryAt ? USAGE_LIMIT_MAX_RUNS : USAGE_LIMIT_MAX_RUNS_UNKNOWN_RESET;
    if (attempts >= maxRuns || retryAt - now > USAGE_LIMIT_MAX_WAIT_MS) return false;
    const retryAtIso = new Date(retryAt).toISOString();
    await store.update(rec.id, { status: 'queued', attempts, retryAt: retryAtIso });
    log.warn({ attempt: attempts, retryAt: retryAtIso, err: err.message }, 'usage limit reached; will retry');
    parkUntil(rec.id, retryAt);
    await threadNote(
      rec.id,
      `:hourglass_flowing_sand: Claude usage limit reached; will retry at ${slackTime(retryAt)}.\n${slackError(err.message)}`,
    );
    return true;
  }

  async function processReview(reviewId: string, knownPr?: PrInfo): Promise<void> {
    const rec = await store.transition(reviewId, ['queued'], 'running');
    if (!rec) return;
    const log = logger.child({ reviewId, pr: prSlug(rec.pr) });
    try {
      // Re-check now rather than trusting the state seen when the link was posted: the review may
      // have waited in the queue while the PR was merged or approved.
      const pr = await fetchPr(gh, rec.pr).catch((err: unknown) => {
        if (knownPr) return knownPr;
        throw err;
      });
      const skip = await skipReason(pr, rec.forced === true);
      if (skip) {
        const skipped = await store.update(reviewId, { status: 'skipped', error: `skipped: ${skip}` });
        // Resumed after a restart, a review may already have announced itself: close that thread.
        if (skipped.startNotice) await threadNote(reviewId, `Stopped: ${escapeMrkdwn(skip)}.`);
        log.info({ reason: skip }, 'not reviewing this PR after all');
        await sourceFinished(rec.source, 'skipped');
        return;
      }
      // A retry after a usage limit continues in the thread of the start message it already has.
      if (!(rec.attempts && rec.startNotice)) await announceStart(reviewId);
      const outcome = await deps.review(rec.pr, reviewId, { pr, signal: shutdownController.signal });
      const reviewed = await store.update(reviewId, {
        headSha: outcome.headSha,
        baseSha: outcome.baseSha,
        baseRef: outcome.pr.baseRef,
        result: outcome.result,
        costUsd: outcome.costUsd,
      });
      // The PR may have moved on between request and checkout, so two requests can end up reviewing
      // the same commit. Under the PR lock, only the first to finish notifies.
      const { superseded, notified } = await withPrLock(prSlug(rec.pr).toLowerCase(), async () => {
        const others = await store.listForPr(rec.pr);
        // A forced review is wanted even for a reviewed commit; it replaces the earlier results instead.
        const earlier = rec.forced
          ? undefined
          : others.find(
              (r) => r.id !== reviewId && r.headSha === outcome.headSha && LIVE_RESULT.has(r.status),
            );
        if (earlier) {
          await store.update(reviewId, {
            status: 'dismissed',
            error: `same commit already reviewed in ${earlier.id}`,
          });
          return { superseded: earlier, notified: undefined };
        }
        const notification = await notify(reviewed, outcome);
        const done = await store.update(reviewId, { status: 'notified', notification });
        // Only once the new notification exists, and only for this commit: a newer head's result stays.
        if (rec.forced) {
          await retireEarlier(others.filter((r) => r.id !== reviewId && r.headSha === outcome.headSha)).catch(
            (err: unknown) => log.warn({ err: errorMessage(err) }, 'could not close earlier notifications'),
          );
        }
        return { superseded: undefined, notified: done };
      });
      if (superseded) {
        log.info({ earlier: superseded.id }, 'same commit was already reviewed; not notifying twice');
        await threadNote(
          reviewId,
          'This commit was already reviewed by an earlier request; see that notification.',
        );
      }
      await sourceFinished(rec.source, 'ok');
      if (notified) await postFindingThread(notified);
    } catch (err) {
      if (shutdownController.signal.aborted) {
        await store.update(reviewId, { status: 'queued' });
        log.info('review interrupted by shutdown; will resume on next start');
        return;
      }
      if (err instanceof ReviewError && err.kind === 'pr_not_open') {
        // Merged or closed while waiting: nothing went wrong, so no ❌ and no error reply.
        await store.update(reviewId, { status: 'skipped', error: err.message });
        log.info({ reason: err.message }, 'not reviewing this PR after all');
        await threadNote(reviewId, `Stopped: ${escapeMrkdwn(err.message)}.`);
        await sourceFinished(rec.source, 'skipped');
        return;
      }
      if (
        err instanceof ReviewError &&
        err.kind === 'usage_limit' &&
        (await waitOutUsageLimit(rec, err, log))
      ) {
        return;
      }
      const message = errorMessage(err);
      const cause = err instanceof Error && err.cause ? errorMessage(err.cause) : undefined;
      log.error({ err: message, cause }, 'review failed');
      await store.update(reviewId, { status: 'failed', error: message });
      await sourceFinished(rec.source, 'failed');
      // Reported in the owner's notify channel, not in the channel where the PR was shared.
      await threadNote(reviewId, `:x: Review failed:\n${slackError(message)}`);
    }
  }

  /** Closes earlier notifications of the PR, so their buttons cannot post next to the forced review. */
  async function retireEarlier(records: readonly ReviewRecord[]): Promise<void> {
    for (const r of records) {
      const done = await store.transition(r.id, ['notified'], 'dismissed');
      if (!done) continue;
      await resolveMessage(done, '🔁 Superseded by a forced re-review of').catch((err: unknown) =>
        logger.warn({ reviewId: r.id, err: errorMessage(err) }, 'could not update the Slack message'),
      );
    }
  }

  async function resolveMessage(rec: ReviewRecord, outcome: string): Promise<void> {
    if (!rec.notification) return;
    await slack.updateMessage({ ...rec.notification, text: outcome, blocks: resolvedBlocks(rec, outcome) });
  }

  async function markStale(rec: ReviewRecord, change: string): Promise<void> {
    const stale = await store.update(rec.id, { status: 'stale' });
    if (!stale.notification) return;
    await slack.updateMessage({
      ...stale.notification,
      text: 'PR changed after the review',
      blocks: staleBlocks(stale, change),
    });
  }

  /** Tells the owner how an earlier, interrupted post ended. */
  async function reportReconciled(rec: ReviewRecord, userId: string): Promise<void> {
    const outcome = await recoverPosting(rec);
    const text = {
      posted: 'This review had already been posted to GitHub.',
      not_posted: 'The earlier attempt did not reach GitHub. Press the button again to post.',
      unknown: 'Still checking whether an earlier attempt reached GitHub. Try again in a minute.',
    }[outcome];
    await slack.postEphemeral({ channel: config.slack.notify_channel, user: userId, text });
  }

  const ephemeral = (userId: string, text: string): Promise<void> =>
    slack.postEphemeral({ channel: config.slack.notify_channel, user: userId, text });

  /** Re-checks the PR right before posting. Returns what to post, or null when it must not be posted. */
  async function preparePost(
    rec: ReviewRecord,
    req: PostRequest,
    userId: string,
  ): Promise<ReviewPayload | null> {
    const pr = await fetchPr(gh, rec.pr);
    if (pr.state !== 'OPEN') {
      const done = await store.update(rec.id, { status: 'dismissed' });
      await resolveMessage(done, `🚪 PR is ${pr.state.toLowerCase()}; nothing was posted for`);
      return null;
    }
    // Never attach a review to a different change than the one reviewed: new commits, a new base
    // branch, or a rewritten base branch (same name, different merge base) all change it.
    if (pr.headSha !== rec.headSha) {
      await markStale(
        rec,
        `new commits (\`${(rec.headSha ?? '').slice(0, 7)}\` → \`${pr.headSha.slice(0, 7)}\`)`,
      );
      return null;
    }
    if (rec.baseRef !== undefined && pr.baseRef !== rec.baseRef) {
      await markStale(rec, `a new base branch (\`${rec.baseRef}\` → \`${pr.baseRef}\`)`);
      return null;
    }
    if (rec.baseSha !== undefined) {
      const mergeBase = await fetchMergeBase(gh, rec.pr, pr.baseRef, pr.headSha);
      if (mergeBase !== rec.baseSha) {
        await markStale(
          rec,
          `a rewritten base branch (merge base \`${rec.baseSha.slice(0, 7)}\` → \`${mergeBase.slice(0, 7)}\`)`,
        );
        return null;
      }
    }
    const commentable = parseCommentableLines(await diffFor(rec.pr));
    const plan = planReview({
      classified: req.classified,
      commentable,
      isOwnPr: isOwnPr(config, pr),
      mode: req.mode,
      post: config.post,
    });
    const leaked = findSecretLike([plan.body, ...plan.comments.map((c) => c.body)].join('\n'));
    if (leaked.length > 0) {
      await store.transition(rec.id, ['posting'], 'notified');
      logger.error(
        { reviewId: rec.id, kinds: leaked },
        'refusing to post: review text looks like it contains secrets',
      );
      await ephemeral(
        userId,
        `:no_entry: Not posted: the review text looks like it contains a secret (${leaked.join(', ')}). Check the review before posting it by hand.`,
      );
      return null;
    }
    return buildReviewPayload({
      headSha: pr.headSha,
      event: plan.event,
      body: `${plan.body}\n\n${reviewMarker(rec.id)}`,
      comments: plan.comments,
    });
  }

  async function post(rec: ReviewRecord, req: PostRequest, userId: string): Promise<void> {
    const claimed = await store.transition(rec.id, ['notified'], 'posting');
    if (!claimed) {
      // Stuck in `posting` from an earlier attempt whose outcome is unknown: check GitHub first.
      if (rec.status === 'posting') await reportReconciled(rec, userId);
      else await ephemeral(userId, 'This review was already handled.');
      return;
    }

    let payload: ReviewPayload | null;
    try {
      payload = await preparePost(claimed, req, userId);
    } catch (err) {
      // Nothing was sent to GitHub yet, so the buttons can safely be offered again.
      await store.transition(rec.id, ['posting'], 'notified');
      logger.error({ reviewId: rec.id, err: errorMessage(err) }, 'could not check the PR before posting');
      await ephemeral(
        userId,
        `:x: Could not check the PR before posting; nothing was posted. Try again.\n${slackError(errorMessage(err))}`,
      );
      return;
    }
    if (!payload) return;

    await store.update(rec.id, { postAttemptAt: new Date().toISOString() });
    try {
      const posted = await postReview(gh, rec.pr, payload);
      logger.info(
        { reviewId: rec.id, event: payload.event, comments: payload.comments.length },
        'review posted',
      );
      await recordPosted(rec, posted.url, payload.event, findingCounts(rec, req.classified));
    } catch (err) {
      logger.error({ reviewId: rec.id, err: errorMessage(err) }, 'posting failed');
      // A timeout or lost response may still have created the review; only a 4xx proves it did not.
      let outcome: 'posted' | 'not_posted' | 'unknown';
      if (isDefiniteRejection(err)) {
        await store.transition(rec.id, ['posting'], 'notified');
        outcome = 'not_posted';
      } else {
        outcome = await recoverPosting(rec);
      }
      if (outcome === 'posted') return;
      await ephemeral(
        userId,
        outcome === 'not_posted'
          ? `:x: Could not post the review. The buttons still work if you want to retry.\n${slackError(errorMessage(err))}`
          : `:warning: Not sure whether the review reached GitHub. Press the button again in a minute; it will check first.\n${slackError(errorMessage(err))}`,
      );
    }
  }

  /**
   * The review is on GitHub from here on. Nothing below may move the record back to `notified`,
   * or the next click would post it a second time.
   */
  async function recordPosted(
    rec: ReviewRecord,
    url: string,
    event: ReviewEvent,
    findings?: PostedCounts,
  ): Promise<void> {
    let current = rec;
    try {
      current = await store.update(rec.id, {
        status: 'posted',
        posted: { url, event, at: new Date().toISOString(), ...(findings ? { findings } : {}) },
      });
    } catch (err) {
      logger.error(
        { reviewId: rec.id, err: errorMessage(err), url },
        'review posted but its state could not be saved',
      );
    }
    await resolveMessage(current, postedOutcome(url, event, findings)).catch((err: unknown) =>
      logger.warn({ reviewId: rec.id, err: errorMessage(err) }, 'could not update the Slack message'),
    );
  }

  /** Checked before registering, so a retry of a stuck post is not mistaken for itself. */
  function startPost(rec: ReviewRecord, choice: PostChoice, userId: string): Promise<void> {
    if (inflightIds.has(rec.id)) return ephemeral(userId, 'This review is being posted right now.');
    const classified = selectFindings(rec.result?.findings ?? [], choice.picks);
    const refused = refusal(rec, choice, classified);
    // Refused before the record is claimed, so the buttons stay usable.
    if (refused) return ephemeral(userId, `:no_entry: Not posted: ${refused}`);
    return track(rec.id, post(rec, { mode: choice.mode, classified }, userId));
  }

  /** Why this button press must not post, judged on the findings the owner left checked. */
  function refusal(rec: ReviewRecord, choice: PostChoice, classified: Classified): string | undefined {
    if (choice.approveOnly) {
      const { blocker } = decideEvent(classified, {
        isOwnPr: isOwnPr(config, rec.pr),
        mode: 'review',
        severityOnFindings: config.post.severity_on_findings,
      });
      return blocker ? APPROVAL_REFUSED[blocker] : undefined;
    }
    // Slack may leave untouched checkboxes out of the payload, so the picks can be missing even
    // from a new notification: refuse an empty comment review either way.
    if ((choice.picks || choice.mode === 'comments_only') && classified.postable.length === 0) {
      return 'nothing is checked. Check the findings to post, or use *Dismiss*.';
    }
    return undefined;
  }

  async function rereview(rec: ReviewRecord, userId: string): Promise<void> {
    if (rec.status !== 'stale') return;
    try {
      // Start the new review first; the old one is closed only once that has worked.
      const pr = await fetchPr(gh, rec.pr);
      const result = await startReview(pr, userId, rec.source);
      const closed = await store.transition(rec.id, ['stale'], 'dismissed');
      if (!closed) return;
      const outcome = result.started
        ? '🔁 Reviewing the latest commit of'
        : `ℹ️ The latest commit was already reviewed (status: ${result.existing.status}) for`;
      await resolveMessage(closed, outcome);
    } catch (err) {
      logger.error({ reviewId: rec.id, err: errorMessage(err) }, 're-review failed');
      await slack.postEphemeral({
        channel: config.slack.notify_channel,
        user: userId,
        text: `:x: Could not start a new review. You can press the button again.\n${slackError(errorMessage(err))}`,
      });
    }
  }

  /** After a crash mid-post, ask GitHub whether the review landed before allowing another click. */
  async function recoverPosting(rec: ReviewRecord): Promise<'posted' | 'not_posted' | 'unknown'> {
    const current = (await store.get(rec.id)) ?? rec;
    try {
      const found = await findPostedReview(gh, rec.pr, config.owner.github_login, reviewMarker(rec.id));
      if (found) {
        logger.info({ reviewId: rec.id, url: found.url }, 'interrupted post had reached GitHub');
        await recordPosted(current, found.url, found.event);
        return 'posted';
      }
      // GitHub may still be processing a request whose response was lost. Only once the attempt is
      // old enough does "not found" mean "never arrived".
      const startedAt = current.postAttemptAt ? Date.parse(current.postAttemptAt) : 0;
      if (Date.now() - startedAt < POST_RECONCILE_GRACE_MS) return 'unknown';
      await store.transition(rec.id, ['posting'], 'notified');
      logger.info({ reviewId: rec.id }, 'interrupted post had not reached GitHub; buttons are active again');
      return 'not_posted';
    } catch (err) {
      logger.warn(
        { reviewId: rec.id, err: errorMessage(err) },
        'could not check an interrupted post; left as posting',
      );
      return 'unknown';
    }
  }

  return {
    async handleMessage(msg) {
      if (!config.slack.watch_channels.includes(msg.channel)) return;
      if (!HANDLED_SUBTYPES.has(msg.subtype) || msg.botId || !msg.user || !msg.text) return;
      // A mention is a forced request; handleMention takes it, so it is not started twice.
      if (msg.mentionsBot) return;
      // Cheap checks on the poster come before running operator-supplied regular expressions.
      if (config.slack.ignored_requesters.includes(msg.user)) {
        logger.debug({ user: msg.user }, 'poster is in ignored_requesters; ignoring');
        return;
      }
      const requesters = config.slack.allowed_requesters;
      if (requesters.length > 0 && !requesters.includes(msg.user)) return;
      if (matchesIgnoredPattern(msg.text)) {
        logger.info(
          { channel: msg.channel, ts: msg.ts },
          'message matches ignore_message_patterns; ignoring',
        );
        return;
      }
      await startLinkedReviews(extractPrRefs(msg.text), msg.user, { channel: msg.channel, ts: msg.ts });
    },

    async handleMention(msg) {
      const { slack: slackConfig } = config;
      const channels = [...slackConfig.watch_channels, slackConfig.notify_channel];
      if (!channels.includes(msg.channel) || msg.botId || !msg.user) return;
      const user = msg.user;
      const reply = (text: string): Promise<void> =>
        slack
          .postEphemeral({ channel: msg.channel, user, text })
          .catch((err: unknown) => logger.warn({ err: errorMessage(err) }, 'could not reply to a mention'));
      if (!canForce(user)) {
        logger.info({ user }, 'forced review refused: not the owner or an allowed requester');
        await reply(`Only <@${config.owner.slack_user_id}> or allowed requesters can ask me for a review.`);
        return;
      }
      const refs = await mentionedPrs(msg);
      if (refs.length === 0) {
        await reply(
          'No PR link found. Mention me with a PR link, or in the thread of a message that has one.',
        );
        return;
      }
      logger.info({ user, prs: refs.map(prSlug) }, 'forced review requested');
      const results = await startLinkedReviews(refs, user, { channel: msg.channel, ts: msg.ts }, true);
      await reply(results.map((r) => linkResultText(r, slackConfig.notify_channel)).join('\n'));
    },

    async handleAction(action) {
      const [reviewId = '', nonce] = action.value.split(':');
      const log = logger.child({ actionId: action.actionId, reviewId, user: action.userId });
      log.info('button pressed');
      // The buttons post under the owner's GitHub account, so nobody else may press them.
      if (action.userId !== config.owner.slack_user_id) {
        log.warn({ owner: config.owner.slack_user_id }, 'button refused: not the configured owner');
        await slack.postEphemeral({
          channel: action.channel ?? config.slack.notify_channel,
          user: action.userId,
          text: `Only <@${config.owner.slack_user_id}> can use these buttons.`,
        });
        return;
      }
      const rec = await store.get(reviewId);
      if (!rec) {
        log.warn('button refused: review not found');
        await slack.postEphemeral({
          channel: config.slack.notify_channel,
          user: action.userId,
          text: 'Review not found.',
        });
        return;
      }
      // A button from an earlier notification of this record must not act on a newer result.
      if (rec.notificationNonce !== undefined && nonce !== rec.notificationNonce) {
        log.warn('button refused: from an older notification');
        await slack.postEphemeral({
          channel: config.slack.notify_channel,
          user: action.userId,
          text: 'This message is out of date; use the latest notification for this PR.',
        });
        return;
      }
      switch (action.actionId) {
        case ACTIONS.postReview:
          return startPost(rec, { mode: 'review', picks: action.picks }, action.userId);
        case ACTIONS.postCommentsOnly:
          return startPost(rec, { mode: 'comments_only', picks: action.picks }, action.userId);
        case ACTIONS.postSelectedApprove:
          return startPost(rec, { mode: 'review', picks: action.picks, approveOnly: true }, action.userId);
        case ACTIONS.dismiss: {
          const done = await store.transition(rec.id, ['notified'], 'dismissed');
          if (done) await resolveMessage(done, '🙈 Dismissed review of');
          return;
        }
        case ACTIONS.rereview:
          return rereview(rec, action.userId);
        default:
          logger.warn({ actionId: action.actionId }, 'unknown action');
      }
    },

    async resumeInterrupted() {
      for (const rec of await store.listPosting()) await recoverPosting(rec);
      for (const rec of await store.listInterrupted()) {
        const queued = rec.status === 'running' ? await store.update(rec.id, { status: 'queued' }) : rec;
        const retryAt = queued.retryAt ? Date.parse(queued.retryAt) : Number.NaN;
        if (retryAt > Date.now()) {
          logger.info(
            { reviewId: queued.id, pr: prSlug(queued.pr), retryAt: queued.retryAt },
            'review still waits for the usage limit to reset',
          );
          parkUntil(queued.id, retryAt);
          continue;
        }
        logger.info({ reviewId: queued.id, pr: prSlug(queued.pr) }, 'resuming interrupted review');
        void queue.add(() => processReview(queued.id));
      }
    },

    async shutdown() {
      // Reviews waiting for a usage limit stay `queued` on disk and are picked up on the next start.
      if (usagePause) clearTimeout(usagePause.timer);
      usagePause = undefined;
      queue.pause();
      queue.clear();
      shutdownController.abort();
      await Promise.allSettled([...inflightPosts]);
      await queue.onIdle();
    },

    idle: () => queue.onIdle(),
  };
}
