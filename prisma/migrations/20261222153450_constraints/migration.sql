-- A rider can never carry more than their capacity.
ALTER TABLE "Rider"
  ADD CONSTRAINT "Rider_load_within_capacity"
  CHECK ("capacity" > 0 AND "activeLoad" >= 0 AND "activeLoad" <= "capacity");

-- Money and quantities must be sensible.
ALTER TABLE "Order" ADD CONSTRAINT "Order_total_positive" CHECK ("total" > 0);
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_values_valid" CHECK ("quantity" > 0 AND "unitPrice" >= 0);

-- At most one live offer per order.
CREATE UNIQUE INDEX "RiderOffer_one_pending_per_order"
  ON "RiderOffer" ("orderId") WHERE "status" = 'PENDING';

-- At most one accepted offer per order.
CREATE UNIQUE INDEX "RiderOffer_one_accepted_per_order"
  ON "RiderOffer" ("orderId") WHERE "status" = 'ACCEPTED';