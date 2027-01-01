import { useEffect, useRef, useState } from 'react';
import type { SupportAnswer } from '../domain/support';
import { ApiError, InvalidResponseError } from '../live/api';

export type AskSupport = (question: string, signal: AbortSignal) => Promise<SupportAnswer>;

export interface Exchange {
  id: number;
  question: string;
  answer: SupportAnswer | null;
  error: string | null;
}
export interface Conversation {
  exchanges: readonly Exchange[];
  draft: string;
  busy: boolean;
  setDraft: (draft: string) => void;
  send: (question: string) => void;
}
interface Stored {
  orderId: string | null;
  draft: string;
  exchanges: readonly Exchange[];
}

const HISTORY_LIMIT = 10;
const empty = (orderId: string | null): Stored => ({ orderId, draft: '', exchanges: [] });

function readable(error: unknown): string {
  if (error instanceof ApiError || error instanceof InvalidResponseError) return error.message;
  return 'Support could not be reached. Check the connection and ask again.';
}

/**
 * The support conversation about one order. It lives above the inspector, so
 * changing tabs or resizing the window keeps it. Only leaving the order clears it
 * and cancels a pending question.
 */
export function useConversation(orderId: string | null, ask: AskSupport): Conversation {
  const [stored, setStored] = useState(() => empty(orderId));
  const pending = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  // Another order, or none: start again. React repeats this render before showing it.
  if (stored.orderId !== orderId) setStored(empty(orderId));
  const { draft, exchanges } = stored;
  const busy = exchanges.some((exchange) => !exchange.answer && !exchange.error);

  useEffect(
    () => () => {
      pending.current?.abort();
    },
    [orderId],
  );

  function update(change: (current: Stored) => Partial<Stored>) {
    setStored((current) => ({ ...current, ...change(current) }));
  }

  async function submit(text: string) {
    const id = ++sequence.current;
    const abort = new AbortController();
    pending.current = abort;
    update((current) => ({
      draft: '',
      exchanges: [...current.exchanges, { id, question: text, answer: null, error: null }].slice(-HISTORY_LIMIT),
    }));
    const settle = (result: Partial<Exchange>) => {
      if (abort.signal.aborted) return;
      update((current) => ({
        exchanges: current.exchanges.map((item) => (item.id === id ? { ...item, ...result } : item)),
      }));
    };
    try {
      settle({ answer: await ask(text, abort.signal) });
    } catch (error) {
      settle({ error: readable(error) });
    }
  }

  return {
    exchanges,
    draft,
    busy,
    setDraft: (next) => {
      update(() => ({ draft: next }));
    },
    send: (question) => {
      const text = question.trim();
      if (text && !busy) void submit(text);
    },
  };
}
