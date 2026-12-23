import type { Order, OrderItem, Payment } from '../../generated/prisma/client.js';

export type OrderWithRelations = Order & { items: OrderItem[]; payment: Payment | null };

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

export function toOrderJson(order: OrderWithRelations) {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    payment_status: order.payment?.status ?? null,
    items: order.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      price: item.unitPrice,
    })),
    drop: { lat: order.dropLat, lng: order.dropLng },
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    paid_at: iso(order.paidAt),
    ready_at: iso(order.readyAt),
    assigned_at: iso(order.assignedAt),
    picked_up_at: iso(order.pickedUpAt),
    delivered_at: iso(order.deliveredAt),
    cancelled_at: iso(order.cancelledAt),
  };
}