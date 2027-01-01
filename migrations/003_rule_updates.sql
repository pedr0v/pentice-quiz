-- Migration 003 holds the rule updates: which version of the house rules each booking got, who must
-- get a change of a rule, and the update texts that a person copied.
-- The conventions are in migration 001.

-- An IANA name. It decides the calendar date of a stay and of a delivery.
ALTER TABLE buildings ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'America/Chicago';

-- ---------------------------------------------------------------------------
-- Booking: the stay dates and the facts that decide which rules apply
-- ---------------------------------------------------------------------------

-- One row for each guest_ref of a building. More than one invite can belong to it.
-- A date is a calendar date in the time zone of the building: YYYY-MM-DD.
CREATE TABLE bookings (
  building_id    INTEGER NOT NULL REFERENCES buildings (id),
  guest_ref      TEXT NOT NULL,
  arrival_date   TEXT CHECK (arrival_date IS date(arrival_date)),
  departure_date TEXT CHECK (departure_date IS date(departure_date)),
  has_car        TEXT NOT NULL DEFAULT 'unknown' CHECK (has_car IN ('yes', 'no', 'unknown')),
  has_pet        TEXT NOT NULL DEFAULT 'unknown' CHECK (has_pet IN ('yes', 'no', 'unknown')),
  has_children   TEXT NOT NULL DEFAULT 'unknown' CHECK (has_children IN ('yes', 'no', 'unknown')),
  PRIMARY KEY (building_id, guest_ref),
  CHECK (arrival_date <= departure_date)
) STRICT, WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- Handoff: an update text that a person copied for one booking
-- ---------------------------------------------------------------------------

-- The changes are a copy of the list that the person saw (RuleChange[]), and the text is the exact
-- text. A handoff is open until it has a delivery or a discard.
CREATE TABLE rule_handoffs (
  id               INTEGER PRIMARY KEY,
  building_id      INTEGER NOT NULL,
  guest_ref        TEXT NOT NULL,
  from_delivery_id INTEGER NOT NULL,
  document_id      INTEGER NOT NULL REFERENCES documents (id),
  fingerprint      TEXT NOT NULL,
  changes          TEXT NOT NULL CHECK (json_valid(changes) AND json_array_length(changes) > 0),
  text             TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  discarded_at     TEXT,
  UNIQUE (id, building_id, guest_ref),
  FOREIGN KEY (building_id, guest_ref) REFERENCES bookings (building_id, guest_ref),
  FOREIGN KEY (from_delivery_id, building_id, guest_ref)
    REFERENCES rule_deliveries (id, building_id, guest_ref)
) STRICT;

CREATE INDEX rule_handoffs_by_booking ON rule_handoffs (building_id, guest_ref);

-- ---------------------------------------------------------------------------
-- Delivery: a booking got one version of the house rules
-- ---------------------------------------------------------------------------

-- The deliveries of a booking are one chain. Each delivery names the previous one, and a delivery
-- has one next delivery at most. The newest delivery has the largest ID.
--   message    the pre-arrival message. The app takes the first invite as its dispatch.
--   update     an update text that a person marked as sent. It has the handoff.
--   page       the guest selected "Got it".
--   migration  the start for a booking that is older than this file.
-- is_assumed is 1 if the app did not see the event.
CREATE TABLE rule_deliveries (
  id                   INTEGER PRIMARY KEY,
  building_id          INTEGER NOT NULL,
  guest_ref            TEXT NOT NULL,
  document_id          INTEGER NOT NULL REFERENCES documents (id),
  channel              TEXT NOT NULL CHECK (channel IN ('message', 'update', 'page', 'migration')),
  is_assumed           INTEGER NOT NULL CHECK (is_assumed IN (0, 1)),
  previous_delivery_id INTEGER UNIQUE,
  handoff_id           INTEGER UNIQUE,
  fingerprint          TEXT,
  changes              TEXT CHECK (json_valid(changes) AND json_array_length(changes) > 0),
  created_at           TEXT NOT NULL,
  UNIQUE (id, building_id, guest_ref),
  FOREIGN KEY (building_id, guest_ref) REFERENCES bookings (building_id, guest_ref),
  FOREIGN KEY (previous_delivery_id, building_id, guest_ref)
    REFERENCES rule_deliveries (id, building_id, guest_ref),
  FOREIGN KEY (handoff_id, building_id, guest_ref)
    REFERENCES rule_handoffs (id, building_id, guest_ref),
  CHECK (is_assumed = 0 OR channel IN ('message', 'migration')),
  CHECK ((handoff_id IS NOT NULL) = (channel = 'update')),
  CHECK ((fingerprint IS NOT NULL) = (channel IN ('update', 'page'))),
  CHECK ((changes IS NOT NULL) = (channel IN ('update', 'page')))
) STRICT;

CREATE INDEX rule_deliveries_by_booking ON rule_deliveries (building_id, guest_ref);

CREATE UNIQUE INDEX rule_deliveries_one_first ON rule_deliveries (building_id, guest_ref)
WHERE previous_delivery_id IS NULL;

CREATE TRIGGER rule_deliveries_no_update BEFORE UPDATE ON rule_deliveries
BEGIN
  SELECT RAISE(ABORT, 'a delivery is immutable');
END;

CREATE TRIGGER rule_deliveries_no_delete BEFORE DELETE ON rule_deliveries
BEGIN
  SELECT RAISE(ABORT, 'a delivery is never deleted');
END;

CREATE TRIGGER rule_deliveries_not_from_a_discard BEFORE INSERT ON rule_deliveries
WHEN (SELECT discarded_at FROM rule_handoffs WHERE id = NEW.handoff_id) IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a discarded handoff makes no delivery');
END;

CREATE TRIGGER rule_handoffs_one_open BEFORE INSERT ON rule_handoffs
WHEN EXISTS (
  SELECT 1 FROM rule_handoffs h
  WHERE h.building_id = NEW.building_id AND h.guest_ref = NEW.guest_ref AND h.discarded_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM rule_deliveries d WHERE d.handoff_id = h.id)
)
BEGIN
  SELECT RAISE(ABORT, 'a booking has one open handoff at most');
END;

-- The trigger compares the values. A list of columns does not see "SET rowid", which changes the ID.
CREATE TRIGGER rule_handoffs_content_is_immutable BEFORE UPDATE ON rule_handoffs
WHEN (OLD.id, OLD.building_id, OLD.guest_ref, OLD.from_delivery_id, OLD.document_id,
      OLD.fingerprint, OLD.changes, OLD.text, OLD.created_at)
  IS NOT (NEW.id, NEW.building_id, NEW.guest_ref, NEW.from_delivery_id, NEW.document_id,
      NEW.fingerprint, NEW.changes, NEW.text, NEW.created_at)
BEGIN
  SELECT RAISE(ABORT, 'a handoff can only be discarded');
END;

CREATE TRIGGER rule_handoffs_discard_once BEFORE UPDATE OF discarded_at ON rule_handoffs
WHEN OLD.discarded_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM rule_deliveries WHERE handoff_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'a closed handoff stays closed');
END;

CREATE TRIGGER rule_handoffs_no_delete BEFORE DELETE ON rule_handoffs
BEGIN
  SELECT RAISE(ABORT, 'a handoff is never deleted');
END;

-- ---------------------------------------------------------------------------
-- Audience: who must get a change of a rule. A person decides it.
-- ---------------------------------------------------------------------------

-- rule_key is the SHA-256 of the rule text after the normalization of the comparison. The same text
-- in a later version has the same key, so the app does not ask again.
-- rule_text and section are the ones that the person saw last.
-- approved_sections has each heading of the rule that a person saw with a decision. The notice of the
-- guest shows the heading, so the rule goes back to the review below another heading.
-- The suggestion comes from a model. It never decides.
CREATE TABLE rule_audiences (
  building_id        INTEGER NOT NULL REFERENCES buildings (id),
  rule_key           TEXT NOT NULL,
  rule_text          TEXT NOT NULL,
  section            TEXT NOT NULL,
  approved_sections  TEXT NOT NULL DEFAULT '[]'
                     CHECK (json_valid(approved_sections) AND json_type(approved_sections) = 'array'),
  suggested_audience TEXT CHECK (suggested_audience IN ('everyone', 'car', 'pet', 'children')),
  suggested_model    TEXT,
  suggested_at       TEXT,
  audience           TEXT CHECK (audience IN ('everyone', 'car', 'pet', 'children')),
  decided_at         TEXT,
  PRIMARY KEY (building_id, rule_key),
  CHECK ((suggested_audience IS NULL) = (suggested_model IS NULL)),
  CHECK ((suggested_audience IS NULL) = (suggested_at IS NULL)),
  CHECK ((audience IS NULL) = (decided_at IS NULL))
) STRICT, WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- The bookings that are older than this file
-- ---------------------------------------------------------------------------

INSERT INTO bookings (building_id, guest_ref)
SELECT DISTINCT building_id, guest_ref FROM invites;

-- The app does not know which version these guests got, so it does not invent an older one.
INSERT INTO rule_deliveries (building_id, guest_ref, document_id, channel, is_assumed, created_at)
SELECT b.building_id, b.guest_ref, building.current_document_id, 'migration', 1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM bookings b JOIN buildings building ON building.id = b.building_id
WHERE building.current_document_id IS NOT NULL
ORDER BY b.building_id, b.guest_ref;
