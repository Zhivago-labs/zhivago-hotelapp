-- Alteração de reserva confirmada (datas e/ou valor) proposta por um lado e aceita pelo outro.
CREATE TABLE "BookingChange" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "proposedById" TEXT NOT NULL,
    "proposedBySide" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "fromStartDate" TIMESTAMP(3) NOT NULL,
    "fromEndDate" TIMESTAMP(3) NOT NULL,
    "fromTotal" DOUBLE PRECISION,
    "toStartDate" TIMESTAMP(3) NOT NULL,
    "toEndDate" TIMESTAMP(3) NOT NULL,
    "toTotal" DOUBLE PRECISION NOT NULL,
    "reason" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingChange_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BookingChange_bookingId_createdAt_idx" ON "BookingChange"("bookingId", "createdAt");

-- No máximo uma proposta em aberto por reserva (Prisma não expressa índice parcial no schema).
CREATE UNIQUE INDEX "BookingChange_one_pending_per_booking" ON "BookingChange"("bookingId") WHERE "status" = 'PENDING';

ALTER TABLE "BookingChange" ADD CONSTRAINT "BookingChange_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
