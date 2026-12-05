import type { FastifyInstance } from 'fastify';
import { authenticate } from '../middlewares/authenticate.js';
import { createBooking, getBookings, approveBooking, rejectBooking, cancelBooking, setBookingDiscount } from '../controllers/bookings.controller.js';
import { proposeBookingChange, listBookingChanges, acceptBookingChange, rejectBookingChange, withdrawBookingChange } from '../controllers/booking-changes.controller.js';

export async function bookingsRoutes(app: FastifyInstance): Promise<void> {
  app.post('/listings/:id/bookings', { preHandler: [authenticate] }, createBooking);
  app.get('/listings/:id/bookings', getBookings);
  app.patch('/bookings/:id/approve', { preHandler: [authenticate] }, approveBooking);
  app.patch('/bookings/:id/reject', { preHandler: [authenticate] }, rejectBooking);
  app.patch('/bookings/:id/cancel', { preHandler: [authenticate] }, cancelBooking);
  app.patch('/bookings/:id/discount', { preHandler: [authenticate] }, setBookingDiscount);
  // Alteração de reserva confirmada: um lado propõe, o outro aceita ou recusa (histórico na reserva).
  app.get('/bookings/:id/changes', { preHandler: [authenticate] }, listBookingChanges);
  app.post('/bookings/:id/changes', { preHandler: [authenticate] }, proposeBookingChange);
  app.patch('/booking-changes/:id/accept', { preHandler: [authenticate] }, acceptBookingChange);
  app.patch('/booking-changes/:id/reject', { preHandler: [authenticate] }, rejectBookingChange);
  app.patch('/booking-changes/:id/withdraw', { preHandler: [authenticate] }, withdrawBookingChange);
}
