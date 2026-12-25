import type { DelayAssessment } from './delays';
import type { EventType, OrderStatus, RiderLocation } from './order';

// Ports of the local classifier in worker/support.js and the renderer in
// worker/answers.js. Demo mode uses them to show the real wording without calling
// the API. Live mode never touches this file: it shows what the backend returned.

export type Intent = 'location' | 'delay' | 'history' | 'unknown';

export interface SupportAnswer extends DelayAssessment {
  order_id: string;
  intent: string;
  status: OrderStatus;
  eta_seconds: number | null;
  location: RiderLocation | null;
  tool_calls: string[];
  selected_tool: string;
  source: 'gemini' | 'local' | 'simulated';
  answer: string;
}

const corpus: Record<Exclude<Intent, 'unknown'>, string[]> = {
  location: [
    'where is my order',
    'where is the rider',
    'track order location',
    'when will food arrive',
    'how long until delivery',
    'order status eta',
    'mera order kahan hai',
    'kab aayega',
    'khana kaha hai',
    'मेरा ऑर्डर कहाँ है',
    'खाना कब आएगा',
    'राइडर कहां है',
  ],
  delay: [
    'why is it late',
    'why is my order taking so long',
    'where is the delay',
    'why is my food delayed',
    'what is the reason for delay',
    'late kyu hai',
    'der kyun ho rahi hai',
    'इतनी देर क्यों हो रही है',
    'ऑर्डर लेट क्यों है',
  ],
  history: ['history timeline events', 'what happened so far', 'ab tak kya hua', 'इतिहास अब तक क्या हुआ'],
};
const stopWords = new Set(['the', 'is', 'my', 'it', 'a', 'for', 'hai']);
const words = (s: string): string[] =>
  (s.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).filter((w) => !stopWords.has(w));

const samples = (Object.entries(corpus) as [Exclude<Intent, 'unknown'>, string[]][]).map(
  ([label, phrases]) => {
    const tokens = words(phrases.join(' '));
    const counts = new Map<string, number>();
    for (const word of tokens) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { label, size: tokens.length, counts };
  },
);
const vocabulary = new Set(samples.flatMap((sample) => [...sample.counts.keys()]));

/** Naive Bayes with add-one smoothing over a tiny phrase list. */
export function classify(question: string): Intent {
  const tokens = words(question).filter((t) => vocabulary.has(t));
  if (!tokens.length) return 'unknown';
  let best: { label: Intent; score: number } = { label: 'unknown', score: -Infinity };
  for (const { label, size, counts } of samples) {
    let score = 0;
    for (const t of tokens)
      score += Math.log((1 + (counts.get(t) ?? 0)) / (size + vocabulary.size));
    if (score > best.score) best = { label, score };
  }
  return best.label;
}

type Translated = [english: string, hinglish: string, hindi: string];
const stages: Record<string, Translated> = {
  PAYMENT_PENDING: ['We’re waiting for payment confirmation.', 'Payment confirm hona baaki hai.', 'पेमेंट की पुष्टि का इंतज़ार है।'],
  AWAITING_RESTAURANT: ['Payment received. The restaurant has yet to accept your order.', 'Payment mil gayi hai. Restaurant ka confirmation baaki hai.', 'पेमेंट मिल गई है। रेस्टोरेंट की मंज़ूरी का इंतज़ार है।'],
  PREPARING: ['The restaurant is preparing your food.', 'Restaurant aapka khana bana raha hai.', 'रेस्टोरेंट आपका खाना तैयार कर रहा है।'],
  AWAITING_RIDER: ['Your food is ready. We’re looking for a delivery rider.', 'Aapka khana ready hai. Abhi delivery rider assign hona baaki hai.', 'आपका खाना तैयार है। अभी डिलीवरी राइडर असाइन होना बाकी है।'],
  AWAITING_PICKUP: ['A rider is assigned and pickup is pending.', 'Rider assign ho gaya hai. Pickup baaki hai.', 'राइडर असाइन हो गया है। अभी खाना उठाना बाकी है।'],
  IN_TRANSIT: ['Your rider has picked up your food.', 'Rider ne aapka khana pick up kar liya hai.', 'राइडर ने आपका खाना ले लिया है।'],
  CANCELLED: ['Your order was cancelled.', 'Aapka order cancel ho gaya hai.', 'आपका ऑर्डर रद्द हो गया है।'],
  DELIVERED: ['Your order was delivered.', 'Aapka order deliver ho gaya hai.', 'आपका ऑर्डर डिलीवर हो गया है।'],
};

function language(question: string): 0 | 1 | 2 {
  if (/[\u0900-\u097f]/u.test(question)) return 2;
  return /\b(mera|meri|kab|kyu|kyun|kahan|kaha|hai|der|khana|aayega|hua|batao)\b/i.test(question)
    ? 1
    : 0;
}

export function renderAnswer(
  question: string,
  status: OrderStatus,
  d: DelayAssessment,
  etaSeconds: number | null,
  intent: Intent,
  history: EventType[] | null,
): string {
  const lang = language(question);
  const text = (...options: Translated): string => options[lang];
  const duration = (value: number): string => {
    const min = Math.floor(value / 60);
    const sec = value % 60;
    const parts: string[] = [];
    if (min) parts.push(`${min} ${text('min', 'min', 'मिनट')}`);
    if (sec || !min) parts.push(`${sec} ${text('sec', 'sec', 'सेकंड')}`);
    return parts.join(' ');
  };
  const closed = d.stage === 'CLOSED';
  const stage = stages[closed ? status : d.stage];
  const parts: string[] = stage ? [stage[lang]] : [];
  if (lang === 0 || status === 'PLACED') parts.push(`(${status})`);
  if (!closed) {
    if (d.stage === 'PREPARING' && d.stage_age_seconds !== null) {
      const t = duration(d.stage_age_seconds);
      parts.push(text(`Preparation time so far: ${t}.`, `Khana banne mein ab tak ${t} lage hain.`, `खाना बनाते हुए ${t} हुए हैं।`));
    }
    if (d.assignment_wait_seconds !== null) {
      const t = duration(d.assignment_wait_seconds);
      parts.push(text(`The current rider search has taken ${t}.`, `Rider ki talaash ko ${t} hue hain.`, `राइडर की तलाश को ${t} हुए हैं।`));
      if (intent === 'delay' && d.food_ready_seconds !== null && d.food_ready_seconds > d.assignment_wait_seconds) {
        const ready = duration(d.food_ready_seconds);
        parts.push(text(`Your food has been ready for ${ready}.`, `Khana ${ready} se ready hai.`, `खाना ${ready} से तैयार है।`));
      }
      if (intent === 'delay' && d.expired_offers > 0) {
        const n = d.expired_offers;
        parts.push(text(`Delivery offers that expired: ${n}.`, `${n} delivery offer expire hue hain.`, `${n} डिलीवरी ऑफ़र की समय सीमा पूरी हो गई है।`));
      }
    }
    if (d.last_ping_age_seconds !== null) {
      const age = duration(d.last_ping_age_seconds);
      parts.push(text(`The last rider update was ${age} ago.`, `Rider ka last update ${age} pehle mila tha.`, `राइडर का आखिरी अपडेट ${age} पहले मिला था।`));
    }
    if (d.delay_category === 'LOCATION_STALE')
      parts.push(text('The rider’s current location is unknown.', 'Abhi rider ki location pata nahi hai.', 'अभी राइडर की लोकेशन पता नहीं है।'));
    if (etaSeconds === null) {
      parts.push(text('No delivery estimate is available yet.', 'Delivery ka estimate abhi nahi mila hai.', 'अभी डिलीवरी के समय का अनुमान उपलब्ध नहीं है।'));
    } else {
      const minutes = Math.ceil(etaSeconds / 60);
      parts.push(
        minutes
          ? text(`Estimated arrival in about ${minutes} min.`, `Delivery mein lagbhag ${minutes} min lag sakte hain.`, `डिलीवरी में लगभग ${minutes} मिनट लग सकते हैं।`)
          : text('Your rider is near the destination.', 'Rider destination ke paas hai.', 'राइडर आपकी मंज़िल के पास है।'),
      );
    }
    if (intent === 'delay') {
      if (d.is_delayed === null) parts.push(text('Timing information is incomplete.', 'Time ki jaankari adhoori hai.', 'समय की जानकारी अधूरी है।'));
      else if (d.is_delayed) parts.push(text('This step needs attention. The cause is unconfirmed.', 'Is step mein deri ki wajah confirm nahi hui hai.', 'देरी का कारण अभी पता नहीं है।'));
      else parts.push(text('This step is within its usual time limit.', 'Ye step abhi normal time limit mein hai.', 'यह चरण अभी सामान्य समय सीमा में है।'));
    }
  }
  if (history)
    parts.push(history.length ? `Recent events, newest first: ${history.join(', ')}.` : 'No events recorded.');
  return parts.join(' ');
}

const toolFor: Record<Intent, string> = {
  history: 'get_order_history',
  location: 'get_tracking',
  delay: 'get_delay_evidence',
  unknown: 'get_order',
};

/** The response the backend's local path would build from the same facts. */
export function buildSupportAnswer(input: {
  orderId: string;
  question: string;
  status: OrderStatus;
  assessment: DelayAssessment;
  etaSeconds: number | null;
  location: RiderLocation | null;
  /** Newest first, at most six, as in worker/tracking.js. */
  recentEvents: EventType[];
}): SupportAnswer {
  const intent = classify(input.question);
  const tool = toolFor[intent];
  return {
    order_id: input.orderId,
    intent,
    status: input.status,
    ...input.assessment,
    eta_seconds: input.etaSeconds,
    location: input.location,
    tool_calls: tool === 'get_order' ? ['get_order'] : ['get_order', tool],
    selected_tool: tool,
    source: 'simulated',
    answer: renderAnswer(
      input.question,
      input.status,
      input.assessment,
      input.etaSeconds,
      intent,
      intent === 'history' ? input.recentEvents : null,
    ),
  };
}
