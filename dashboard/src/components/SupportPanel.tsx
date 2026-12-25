import { ArrowUp, Database, FlaskConical, Sparkles } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { SupportAnswer } from '../domain/support';
import type { Conversation } from '../state/conversation';
import { Notice } from './ui';

const SUGGESTIONS = [
  'Where is my order?',
  'Why is it late?',
  'Has my rider picked up the order?',
  'Mera order kahan hai?',
];
/** The backend rejects longer questions. */
const MAX_LENGTH = 512;

const SOURCES = {
  gemini: { Icon: Sparkles, text: 'Live. Gemini picked the tool, the backend wrote the answer' },
  local: { Icon: Database, text: 'Live. Backend classifier, no AI model used' },
  simulated: { Icon: FlaskConical, text: 'Simulated. No AI model or API was called' },
};

function Answer({ answer }: { answer: SupportAnswer }) {
  const { Icon, text } = SOURCES[answer.source];
  return (
    <div className="space-y-1.5">
      <p>{answer.answer}</p>
      <p className="flex items-center gap-1.5 text-xs text-ink-3">
        <Icon size={12} aria-hidden="true" />
        {text}
      </p>
      <p className="text-xs text-ink-3">
        Facts from <code className="font-mono">{answer.selected_tool}</code>
      </p>
    </div>
  );
}

export function SupportPanel({ conversation, simulated }: { conversation: Conversation; simulated: boolean }) {
  const { exchanges, draft, busy, setDraft, send } = conversation;
  const end = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (exchanges.length) end.current?.scrollIntoView({ block: 'nearest' });
  }, [exchanges]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4" aria-live="polite">
        {exchanges.length === 0 && (
          <div className="space-y-3">
            <p className="text-sm text-ink-2">
              {simulated
                ? 'Ask about this order. In demo mode the browser applies the backend’s own answer rules to simulated facts.'
                : 'Ask about this order. The backend answers from its records, in English, Hindi or Hinglish.'}
            </p>
            <ul className="space-y-1.5">
              {SUGGESTIONS.map((question) => (
                <li key={question}>
                  <button
                    type="button"
                    className="btn w-full justify-start"
                    onClick={() => {
                      send(question);
                      // These buttons disappear, so hand focus to the next useful control.
                      field.current?.focus();
                    }}
                  >
                    {question}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {exchanges.map((exchange) => (
          <article key={exchange.id} className="space-y-2">
            <p className="ml-auto w-fit max-w-[85%] rounded-lg bg-hover px-3 py-1.5 text-sm">{exchange.question}</p>
            {exchange.answer && <Answer answer={exchange.answer} />}
            {exchange.error && <Notice>{exchange.error}</Notice>}
            {!exchange.answer && !exchange.error && <p className="text-sm text-ink-2">Checking the order…</p>}
          </article>
        ))}
        <div ref={end} />
      </div>
      <form
        className="flex gap-2 border-t border-line p-3"
        onSubmit={(event) => {
          event.preventDefault();
          send(draft);
        }}
      >
        <label className="flex-1">
          <span className="sr-only">Your question</span>
          <input
            ref={field}
            className="field"
            placeholder="Ask about this order"
            maxLength={MAX_LENGTH}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
          />
        </label>
        <button type="submit" className="btn btn-primary btn-icon" disabled={busy || !draft.trim()}>
          <ArrowUp size={16} aria-hidden="true" />
          <span className="sr-only">Ask support</span>
        </button>
      </form>
    </div>
  );
}
