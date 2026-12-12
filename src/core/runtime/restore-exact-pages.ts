import type { KernelStores } from '../../storage/kernel/create-kernel-stores.ts';
import type { PageRegistry } from '../../browser/page-registry.ts';
import type { PageBindingRepository } from '../../storage/page-binding-repository.ts';
import type { TeamDirectory } from '../team-directory.ts';
import type { ActorScheduler } from '../../scheduler/actor-scheduler.ts';

import type { PageRecoveryAnchor } from '../../storage/kernel/public-scan-store.ts';

type HoldReason = 'session' | 'binding' | 'target' | 'ownership' | 'url' |
  'missing_page' | 'duplicate_page' | 'ack' | 'rendered_turn' | 'changed' | 'read_error';

interface RestorePagesInput {
  readonly onlyTasks?: ReadonlySet<string>;
  readonly onHeld?: (taskId: string, reason: HoldReason) => void;
  readonly verifyRenderedTurn?: (page: ReturnType<PageRegistry['pageForObservation']>,
    expected: PageRecoveryAnchor) => Promise<boolean>;
  readonly repository: KernelStores;
  readonly teamDirectory: TeamDirectory;
  readonly pageRegistry: PageRegistry;
  readonly pageBindings: PageBindingRepository;
  readonly actorScheduler: ActorScheduler;
  readonly chatgptUrl: string;
}

async function verifyReplacementTarget(
  input: RestorePagesInput, owner: ReturnType<KernelStores['scans']['scanCurrentPublicPageOwners']>[number],
  session: ReturnType<TeamDirectory['getCurrentSession']>, priorTarget: string,
) {
  const { pageRegistry: pages, pageBindings, repository } = input;
  const conversationId = owner.providerConversationId;
  if (!conversationId || !input.verifyRenderedTurn) return 'target';
  const candidates = pages.findByConversation(conversationId);
  if (candidates.length !== 1) return candidates.length ? 'duplicate_page' : 'missing_page';
  const page = pages.refreshPage(candidates[0]!.pageKey);
  const exactUrl = new URL('/c/' + encodeURIComponent(conversationId), input.chatgptUrl).href;
  if (page.url !== exactUrl || page.state !== 'unbound' || !page.targetId ||
      page.sessionId !== null || page.generation !== null ||
      pageBindings.hasCurrentTargetOwner(page.targetId)) return 'ownership';
  const anchor = repository.scans.readPageRecoveryAnchor(owner);
  if (!anchor || anchor.sessionId !== session.sessionId || anchor.generation !== session.generation) {
    return 'ack';
  }
  if (!await input.verifyRenderedTurn(pages.pageForObservation(page.pageKey, page.bindingEpoch),
      anchor)) return 'rendered_turn';

  // A page read yields to navigation, cancellation and other Tasks. Recheck
  // the durable slot, exact turn and the unclaimed page before taking a lease.
  return () => {
    const durable = repository.scans.readPageRecoveryAnchor(owner);
    const current = input.teamDirectory.getCurrentSession(owner.projectId, owner.slotId);
    const live = pages.refreshPage(page.pageKey);
    if (!durable || durable.messageId !== anchor.messageId || durable.turnId !== anchor.turnId ||
        durable.textHash !== anchor.textHash || durable.sessionId !== anchor.sessionId ||
        durable.generation !== anchor.generation || current.pageKey !== session.pageKey ||
        current.sessionId !== session.sessionId || current.generation !== session.generation ||
        current.conversationId !== conversationId || live.bindingEpoch !== page.bindingEpoch ||
        !live.targetId || live.targetId !== page.targetId || live.url !== exactUrl ||
        live.state !== 'unbound' ||
        pages.findByConversation(conversationId).length !== 1 ||
        pages.listBindings({ includeClosed: false }).some(p => p.targetId === priorTarget) ||
        pageBindings.hasCurrentTargetOwner(live.targetId)) return null;
    return live;
  };
}

export async function restoreSemanticPageBindings(
  input: RestorePagesInput,
): Promise<{ scanned: number; rebound: number; held: number }> {
  const owners = input.repository.scans.scanCurrentPublicPageOwners('chatgpt')
    .filter(owner => !input.onlyTasks || input.onlyTasks.has(owner.taskId));
  const providerOrigin = new URL(input.chatgptUrl).origin;
  let rebound = 0;
  let held = 0;
  for (const owner of owners) {
    const hold = (reason: HoldReason) => {
      held++;
      input.onHeld?.(owner.taskId, reason);
    };
    try {
      const session = input.teamDirectory.getCurrentSession(owner.projectId, owner.slotId);
      if (session.teamId !== owner.projectId || session.roleKey !== owner.slotId ||
          session.provider !== 'chatgpt' || session.generation < 1 ||
          session.pageKey === null ||
          session.conversationId !== owner.providerConversationId) {
        hold('session');
        continue;
      }
      const persisted = input.pageBindings.get(session.pageKey);
      if (!persisted || persisted.targetId === null ||
          persisted.sessionId !== session.sessionId ||
          persisted.generation !== session.generation ||
          (session.conversationId !== null &&
            persisted.conversationId !== session.conversationId)) {
        hold('binding');
        continue;
      }
      const candidates = input.pageRegistry.listBindings({ includeClosed: false })
        .filter(binding => binding.targetId === persisted.targetId);
      const replacement = candidates.length === 0
        ? await verifyReplacementTarget(input, owner, session, persisted.targetId) : null;
      if (typeof replacement === 'string') {
        hold(replacement);
        continue;
      }
      const page = candidates.length === 1
        ? input.pageRegistry.refreshPage(candidates[0]!.pageKey) : replacement?.();
      if (!page || (candidates.length === 1 && page.targetId !== persisted.targetId)) {
        hold(replacement ? 'changed' : 'target');
        continue;
      }
      if (page.state !== 'unbound' || page.sessionId !== null || page.generation !== null) {
        // Idempotent when this Core already restored the same exact generation.
        if (page.sessionId === session.sessionId &&
            page.generation === session.generation &&
            page.pageKey === session.pageKey &&
            page.conversationId === session.conversationId &&
            (page.state === 'owned' || page.state === 'reserved')) {
          rebound++;
          continue;
        }
        hold('ownership');
        continue;
      }
      const url = new URL(page.url);
      if (session.conversationId !== null) {
        if (page.conversationId !== session.conversationId ||
            input.pageRegistry.findByConversation(session.conversationId).length !== 1 ||
            url.origin !== providerOrigin ||
            url.pathname !== `/c/${encodeURIComponent(session.conversationId)}` ||
            url.search !== '' || url.hash !== '') {
          hold('url');
          continue;
        }
        input.pageRegistry.bindPage(page.pageKey, {
          sessionId: session.sessionId, generation: session.generation,
          conversationId: session.conversationId,
        });
      } else if (page.conversationId === null &&
          (page.url === 'about:blank' ||
            (url.origin === providerOrigin && url.pathname === '/' &&
              url.search === '' && url.hash === ''))) {
        input.pageRegistry.reservePage(page.pageKey, {
          sessionId: session.sessionId, generation: session.generation,
          conversationId: null,
        });
      } else if (page.conversationId !== null &&
          url.origin === providerOrigin &&
          url.pathname === `/c/${encodeURIComponent(page.conversationId)}` &&
          url.search === '' && url.hash === '') {
        // A root POST may have navigated to a conversation before exact ACK.
        // Retain target identity for read-only canonical reconciliation only.
        input.pageRegistry.reserveUnknownConversationCandidate(page.pageKey, {
          sessionId: session.sessionId, generation: session.generation,
          targetId: persisted.targetId,
        });
      } else {
        hold('url');
        continue;
      }
      await input.actorScheduler.updateGeneration(session.sessionId, session.generation,
        { pageKey: page.pageKey }, 'semantic.restart-exact-target-rebound');
      rebound++;
    } catch {
      // Missing or stale identity must fail closed, never become a new POST.
      hold('read_error');
    }
  }
  return { scanned: owners.length, rebound, held };
}

/** Retry only the original held owners while Chrome restores tabs. The
 * existing recovery tick owns scheduling. No new poller or provider action. */
export function createPageRecovery(input: RestorePagesInput, launchTimeoutMs: number,
  now = Date.now) {
  let pending = new Set<string>();
  let deadline = 0;
  let active: Promise<unknown> | null = null;
  const scan = async (onlyTasks?: ReadonlySet<string>) => {
    const retry = new Set<string>();
    const reasons: Partial<Record<HoldReason, number>> = {};
    const report = await restoreSemanticPageBindings({
      ...input, ...(onlyTasks ? { onlyTasks } : {}),
      onHeld(taskId, reason) {
        reasons[reason] = (reasons[reason] ?? 0) + 1;
        if (reason === 'missing_page' || reason === 'rendered_turn' || reason === 'read_error') {
          retry.add(taskId);
        }
      },
    });
    pending = retry;
    return { ...report, reasons };
  };
  return {
    async restore() {
      await active?.catch(() => undefined);
      const report = await scan();
      deadline = now() + launchTimeoutMs;
      return report;
    },
    retry() {
      if (!pending.size || active || now() > deadline) return null;
      const work = scan(pending).finally(() => { active = null; });
      active = work;
      return work;
    },
    async drain() { await active?.catch(() => undefined); },
  };
}
