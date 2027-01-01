import { type Database, execute, queryAll, queryOne } from "../db/database.ts";
import { AppError } from "../errors.ts";
import type { BookingInput, BookingView } from "./contract.ts";

/** One booking: a building and the `guestRef` in it. Two buildings can use the same `guestRef`. */
export type BookingKey = { buildingId: number; guestRef: string };

export const BOOKING_COLUMNS = `b.guest_ref AS guestRef, b.arrival_date AS arrivalDate,
  b.departure_date AS departureDate, b.has_car AS hasCar, b.has_pet AS hasPet,
  b.has_children AS hasChildren`;

const NEW_BOOKING: BookingInput = {
  arrivalDate: null,
  departureDate: null,
  hasCar: "unknown",
  hasPet: "unknown",
  hasChildren: "unknown",
};

export function listBookings(db: Database, buildingId: number): BookingView[] {
  return queryAll(
    db,
    `SELECT ${BOOKING_COLUMNS} FROM bookings b WHERE b.building_id = :buildingId
     ORDER BY b.guest_ref`,
    { buildingId },
  );
}

/** Returns the booking, or throws a 404 error. */
export function getBooking(db: Database, { buildingId, guestRef }: BookingKey): BookingView {
  const booking = findBooking(db, { buildingId, guestRef });
  if (!booking) throw new AppError(404, "unknown_booking", "This booking does not exist.");
  return booking;
}

function findBooking(db: Database, { buildingId, guestRef }: BookingKey): BookingView | undefined {
  return queryOne(
    db,
    `SELECT ${BOOKING_COLUMNS} FROM bookings b
     WHERE b.building_id = :buildingId AND b.guest_ref = :guestRef`,
    { buildingId, guestRef },
  );
}

/**
 * Adds or changes a booking. A field that the input leaves out keeps its stored value. The caller
 * opens the transaction, because the check of the two dates needs the stored values.
 */
export function saveBooking(
  db: Database,
  { buildingId, guestRef }: BookingKey,
  input: BookingInput,
): void {
  const stored = findBooking(db, { buildingId, guestRef });
  const booking = { ...NEW_BOOKING, ...stored, ...input, guestRef } as BookingView;
  const { arrivalDate, departureDate } = booking;
  if (arrivalDate !== null && departureDate !== null && arrivalDate > departureDate) {
    const message = "The arrival date must not be after the departure date.";
    throw new AppError(400, "invalid_request", message);
  }
  execute(
    db,
    `INSERT INTO bookings (building_id, guest_ref, arrival_date, departure_date, has_car, has_pet,
       has_children)
     VALUES (:buildingId, :guestRef, :arrivalDate, :departureDate, :hasCar, :hasPet, :hasChildren)
     ON CONFLICT (building_id, guest_ref) DO UPDATE
     SET arrival_date = excluded.arrival_date, departure_date = excluded.departure_date,
       has_car = excluded.has_car, has_pet = excluded.has_pet,
       has_children = excluded.has_children`,
    { buildingId, ...booking },
  );
}
