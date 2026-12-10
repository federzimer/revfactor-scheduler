-- Apply before releasing the new booking route. PostgreSQL will reject this
-- migration if historical confirmed bookings overlap; review those manually.
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "Booking" ADD CONSTRAINT booking_active_slot_exclusion
  EXCLUDE USING gist (
    "userId" WITH =,
    date WITH =,
    int4range(replace("startTime", ':', '')::int, replace("endTime", ':', '')::int, '[)') WITH &&
  ) WHERE (status IN ('pending_calendar', 'confirmed'));
