import type { Page } from 'playwright-core';
import { createHash } from 'node:crypto';

import { CHATGPT_SELECTORS } from './selectors.ts';

export interface ChatGptMessage {
  readonly elementIndex?: number;
  readonly rootIndex: number;
  readonly role: 'user' | 'assistant';
  readonly messageId: string | null;
  readonly turnId: string | null;
  readonly explicitTurnId: string | null;
  readonly text: string;
  readonly terminalMarker: boolean;
  readonly streamingMarker: boolean;
  readonly artifacts?: readonly { source: string; name: string; mediaType: string | null }[];
}

/** An absent renderer turn ID is not evidence that two canonical IDs disagree. */
export function matchesSubmittedChatGptUser(
  message: ChatGptMessage,
  identity: { readonly submittedUserMessageId: string | null; readonly submittedUserTurnId: string | null },
): boolean {
  if (message.role !== 'user') return false;
  if (identity.submittedUserMessageId !== null) {
    return message.messageId === identity.submittedUserMessageId &&
      (identity.submittedUserTurnId === null || message.explicitTurnId === null ||
        message.explicitTurnId === identity.submittedUserTurnId);
  }
  return identity.submittedUserTurnId !== null && message.turnId === identity.submittedUserTurnId;
}

export async function readChatGptMessages(page: Page, includeArtifacts = false): Promise<ChatGptMessage[]> {
  return (await readChatGptMessageObservation(page, includeArtifacts)).messages;
}

export async function verifyRenderedChatGptTurn(page: Page, expected: {
  messageId: string; turnId: string; textHash: string;
}): Promise<boolean> {
  const users = (await readChatGptMessages(page)).filter(message => message.role === 'user');
  const last = users.at(-1);
  return !!last && users.filter(user => user.messageId === expected.messageId).length === 1 &&
    matchesSubmittedChatGptUser(last, {
      submittedUserMessageId: expected.messageId, submittedUserTurnId: expected.turnId,
    }) && createHash('sha256').update(last.text).digest('hex') === expected.textHash;
}

/** Only a latest mounted assistant stream blocks a new, not-yet-anchored task. */
export async function hasMountedChatGptStream(page: Page): Promise<boolean> {
  const messages = await readChatGptMessages(page);
  return messages.some((message, index) => message.role === 'assistant' && message.streamingMarker &&
    !messages.slice(index + 1).some(next => next.rootIndex === message.rootIndex));
}

/** Diagnostics and parsed messages come from one renderer task, never a second DOM sample. */
export async function readChatGptMessageObservation(page: Page, includeArtifacts = false, anchorIds: readonly string[] = []) {
  const identitySelector = '[data-message-id], [data-turn-id], [data-chatgpt-search-message-ids], [data-chatgpt-selection-message-id]';
  return await page.locator(`${CHATGPT_SELECTORS.messages}, ${identitySelector}`).evaluateAll((elements, { selector, artifactSelector, includeArtifacts, anchorIds }) => {
    const writingBlock = '[data-oai-writing-block-surface], [data-testid="chatgpt-writing-block"]';
    const followup = '[class~="group/suggested-followup"]';
    const renderedText = (element: HTMLElement): string => element.innerText ?? element.textContent ?? '';
    const assistantText = (element: HTMLElement): string => {
      if (element.matches(followup) || element.getAttribute('aria-hidden') === 'true') return '';
      if (element.matches(writingBlock)) {
        const editor = element.querySelector<HTMLElement>('.writing-block-editor [role="textbox"]');
        if (editor !== null) return renderedText(editor);
      }
      if (element.querySelector(`${writingBlock}, ${followup}`) === null) return renderedText(element);
      // Writing-block chrome and suggested follow-ups share the answer wrapper.
      // Read authored document/prose in order, without changing the live DOM.
      return [...element.childNodes].map(child => child instanceof HTMLElement
        ? assistantText(child) : child.textContent ?? '').filter(text => text.trim() !== '').join('\n\n');
    };
    const messages: ChatGptMessage[] = [];
    const seen = new Set<Element>();
    const nodes = elements.filter(element => element.matches(selector)) as HTMLElement[];
    const roots: Node[] = [];
    for (const [elementIndex, node] of nodes.entries()) {
      // Search groups are not message identities. Read each renderer once;
      // preserve selector indices used by exact artifact collection.
      if (!node.hasAttribute('data-dil-message-id') && node.querySelector('[data-dil-message-id]') !== null) continue;
      const renderedId = node.getAttribute('data-dil-message-id');
      if (renderedId !== null && !(node.closest('[data-chatgpt-search-message-ids]')?.getAttribute('data-chatgpt-search-message-ids') ?? '').split(/\s+/).includes(renderedId)) continue;
      const identityNode = node.closest<HTMLElement>('[data-message-id], [data-turn-id], [data-dil-message-id]') ?? node;
      const legacyRole = node.getAttribute('data-message-author-role');
      const userBubble = node.querySelector<HTMLElement>('[data-user-message-bubble]');
      const assistantGroup = node.closest('[data-chatgpt-search-unit-key]');
      const renderedAssistant = renderedId !== null &&
        assistantGroup?.getAttribute('data-chatgpt-search-unit-key')?.endsWith(':assistant') === true;
      const assistantContent = renderedAssistant ? node : node.querySelector<HTMLElement>('[data-chatgpt-selection-message-id]');
      const role = legacyRole === 'user' || (legacyRole === null && userBubble !== null)
        ? 'user'
        : legacyRole === 'assistant' || (legacyRole === null && assistantContent !== null)
          ? 'assistant'
          : null;
      if (role === null) continue;
      if (seen.has(identityNode)) continue;
      seen.add(identityNode);

      const searchIds = (node.getAttribute('data-chatgpt-search-message-ids') ?? '').split(/\s+/).filter(Boolean);
      const uniqueSearchIds = [...new Set(searchIds)];
      const searchId = uniqueSearchIds.length === 1 ? uniqueSearchIds[0]! : null;
      const messageId = identityNode.getAttribute('data-message-id') ??
        node.getAttribute('data-message-id') ?? node.getAttribute('data-dil-message-id') ?? searchId;
      const explicitTurnId = identityNode.getAttribute('data-turn-id') ?? node.getAttribute('data-turn-id');
      const turnId = explicitTurnId ?? messageId;
      const status = (identityNode.getAttribute('data-message-status') ??
        node.getAttribute('data-message-status') ??
        identityNode.getAttribute('data-status') ?? '').toLowerCase();
      const endTurn = identityNode.getAttribute('data-end-turn');
      const isStreaming = identityNode.getAttribute('data-is-streaming');
      const ariaBusy = identityNode.getAttribute('aria-busy');
      const content = role === 'user'
        ? userBubble ?? identityNode.querySelector<HTMLElement>(
          '[data-message-content], [data-testid="message-content"], .markdown',
        ) ?? node
        : assistantContent ?? identityNode.querySelector<HTMLElement>(
          '[data-message-content], [data-testid="message-content"], .markdown',
        ) ?? node;
      const root = node.getRootNode();
      if (!roots.includes(root)) roots.push(root);
      let artifactScope = identityNode;
      if (includeArtifacts && renderedAssistant && messageId !== null) {
        // Current DIL keeps authored text inside the answer ID, while
        // attachment controls can be siblings in the exact assistant group.
        // Widen only for a single uniquely bound message; never the page.
        const group = node.closest<HTMLElement>('[data-chatgpt-search-message-ids]');
        const selection = node.closest<HTMLElement>('[data-chatgpt-selection-message-id]');
        const groupIds = [...new Set((group?.getAttribute('data-chatgpt-search-message-ids') ?? '').split(/\s+/).filter(Boolean))];
        if (group?.getAttribute('data-chatgpt-search-unit-key')?.endsWith(':assistant') === true &&
          groupIds.length === 1 && groupIds[0] === messageId &&
          selection?.getAttribute('data-chatgpt-selection-message-id') === messageId &&
          group.querySelectorAll('[data-dil-message-id]').length === 1 &&
          group.contains(selection)) artifactScope = group;
      }
      messages.push({
        rootIndex: roots.indexOf(root),
        ...(includeArtifacts ? { elementIndex } : {}),
        ...(includeArtifacts ? { artifacts: [...artifactScope.querySelectorAll(artifactSelector)].map((element) => ({
          source: element instanceof HTMLAnchorElement ? element.href : element instanceof HTMLImageElement ? element.src : '',
          name: (element instanceof HTMLAnchorElement ? element.download : element instanceof HTMLImageElement ? element.alt : '') || element.textContent?.trim() || '',
          mediaType: element instanceof HTMLImageElement ? 'image/*' : null,
        })) } : {}),
        role,
        messageId,
        turnId,
        explicitTurnId,
        text: (role === 'assistant' ? assistantText(content) : renderedText(content)).replaceAll('\r\n', '\n'),
        terminalMarker: /^(complete|completed|finished|finished_successfully|success)$/.test(status) ||
          endTurn === 'true' || isStreaming === 'false',
        streamingMarker: /^(in_progress|streaming|generating|pending)$/.test(status) ||
          isStreaming === 'true' || ariaBusy === 'true',
      });
    }
    const anchorAttributeMatches = { messageId: 0, turnId: 0, searchMessageIds: 0, selectionMessageId: 0 };
    let anchorOutsideSelectorCount = 0;
    const attributes = [
      ['data-message-id', 'messageId'], ['data-turn-id', 'turnId'],
      ['data-chatgpt-search-message-ids', 'searchMessageIds'],
      ['data-chatgpt-selection-message-id', 'selectionMessageId'],
    ] as const;
    if (anchorIds.length > 0) {
      for (const node of elements) {
        let matched = false;
        for (const [attribute, key] of attributes) {
          const value = node.getAttribute(attribute);
          const values = key === 'searchMessageIds' ? (value ?? '').split(/\s+/) : [value];
          if (values.some(id => id !== null && anchorIds.includes(id))) {
            anchorAttributeMatches[key]++;
            matched = true;
          }
        }
        if (matched && !node.matches(selector) && node.closest(selector) === null && node.querySelector(selector) === null) {
          anchorOutsideSelectorCount++;
        }
      }
    }
    return { messages, diagnostics: {
      observedAt: new Date().toISOString(), scope: 'document-and-open-shadow-dom' as const,
      selectorMatchCount: nodes.length, parsedMessageCount: messages.length,
      // No text, URLs, titles, DOM HTML, composer contents or network data.
      parsedMessages: messages.slice(0, 100).map(({ role, messageId, turnId }) => ({ role, messageId, turnId })),
      parsedMessagesTruncated: messages.length > 100,
      anchorAttributeMatches, anchorOutsideSelectorCount,
    } };
  }, { selector: CHATGPT_SELECTORS.messages, artifactSelector: CHATGPT_SELECTORS.artifactLinks.join(', '), includeArtifacts, anchorIds });
}
