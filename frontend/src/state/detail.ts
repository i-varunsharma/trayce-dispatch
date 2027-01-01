import type { DelayAssessment } from '../domain/delays';
import type { LatLng } from '../domain/geo';
import type { Offer, OrderEvent, OrderItem, OrderStatus } from '../domain/order';

/**
 * What the inspector shows. Both modes produce this shape. `null` means "this
 * source does not provide it", and the UI says so instead of guessing.
 */
export interface OrderDetail {
  id: string;
  status: OrderStatus;
  paid: boolean;
  total: number;
  items: OrderItem[];
  now: number;
  createdMs: number;
  updatedMs: number;
  restaurant: { id: string; name: string | null; location: LatLng | null };
  customer: { id: string; location: LatLng | null };
  rider: RiderDetail | null;
  /** Nobody is looking for a rider any more. */
  searchEnded: boolean;
  etaSeconds: number | null;
  timeline: readonly OrderEvent[];
  /** False when only changes seen during this session are known. */
  timelineComplete: boolean;
  /** True when the timeline is the backend's own event history. */
  timelineRecorded: boolean;
  offers: readonly Offer[] | null;
  delay: DelayAssessment | null;
  /** When `delay` was measured, if that was a moment ago rather than now. */
  delayCheckedMs: number | null;
}

export interface RiderDetail {
  id: string;
  /** Null after the order closes, when the API stops sharing the position. */
  location: LatLng | null;
  seenMs: number | null;
  online: boolean | null;
  slots: { used: number; capacity: number } | null;
}
