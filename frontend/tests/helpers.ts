import type { OrderSnapshot } from '../src/domain/order';

export function order(changes: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    id: '3f0c9a52-1111-4222-8333-444455556666',
    status: 'READY',
    total: 180,
    paid: true,
    customer_id: 'c1',
    restaurant_id: 'r1',
    rider_id: null,
    delivery_location: { lat: 28.62, lng: 77.22 },
    items: [{ name: 'Thali', quantity: 1, price: 180 }],
    created_at: '2026-12-25T10:00:00.000Z',
    updated_at: '2026-12-25T10:05:00.000Z',
    rider_location: null,
    eta_seconds: null,
    search_ended: false,
    search_retries_left: 3,
    ...changes,
  };
}
export const supportBody = (changes: Record<string, unknown> = {}) => ({
  order_id: 'o1', intent: 'delay', status: 'READY', stage: 'AWAITING_RIDER', delay_reason: 'AWAITING_RIDER',
  order_age_seconds: 300, stage_age_seconds: 20, food_ready_seconds: 20, assignment_wait_seconds: 20,
  last_ping_age_seconds: null, expired_offers: 0, threshold_seconds: 180, is_delayed: false,
  delay_category: 'ON_TRACK', verified_root_cause: null, eta_seconds: null, location: null,
  tool_calls: ['get_order', 'get_delay_evidence'], selected_tool: 'get_delay_evidence', source: 'local',
  answer: 'Your food is ready.', ...changes,
});
export const frame = (snapshot: unknown): string => `event: order\ndata: ${JSON.stringify(snapshot)}\n\n`;

export function token(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.signature`;
}

/** A stream the test can write to, end or break, like a real socket. */
export function socket() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  const response = new Response(body, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
  return {
    response,
    /** Real fetch errors the body when its signal aborts. Copy that behaviour. */
    open: (signal: AbortSignal) => {
      signal.addEventListener('abort', () => {
        try {
          controller.error(signal.reason);
        } catch {
          // Already closed.
        }
      });
      return response;
    },
    send: (text: string) => {
      controller.enqueue(encoder.encode(text));
    },
    end: () => {
      controller.close();
    },
    fail: () => {
      controller.error(new TypeError('network error'));
    },
  };
}
