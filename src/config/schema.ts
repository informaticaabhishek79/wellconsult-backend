import { query } from './database';
import { logger } from '../utils/logger';

/* Idempotent schema additions for doctor verification & platform commission.
   Runs on every start; each statement is safe to repeat. */
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS platform_settings (
     key TEXT PRIMARY KEY,
     value JSONB NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_by UUID
   )`,
  `INSERT INTO platform_settings (key, value) VALUES ('commission', '{"default_pct": 20}') ON CONFLICT (key) DO NOTHING`,

  // Licence & council details
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS reg_year INTEGER`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS practice_license_no TEXT`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS practice_license_authority TEXT`,

  // Commission agreement
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS commission_pct NUMERIC(5,2)`, // per-doctor override (NULL = default)
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS commission_status TEXT NOT NULL DEFAULT 'pending'`, // pending | accepted | declined
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS commission_accepted_pct NUMERIC(5,2)`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS commission_responded_at TIMESTAMPTZ`,

  // Admin's register check
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS register_check JSONB`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS verified_by UUID`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS rejection_reason TEXT`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ`,

  // Allow the new document type (old check constraint, if any, listed fixed types)
  `ALTER TABLE doctor_documents DROP CONSTRAINT IF EXISTS doctor_documents_document_type_check`,

  // Instant consultations carry the 15-minute promise; scheduled ones do not
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS is_instant BOOLEAN NOT NULL DEFAULT FALSE`,


  // ── Billing & instant-consultation engine ───────────────────────────
  `INSERT INTO platform_settings (key, value) VALUES ('billing', '{"tax_pct": 0, "patient_full_refund_hours": 2, "slot_hold_minutes": 15, "instant_sla_minutes": 15, "instant_escalate_minutes": 5}') ON CONFLICT (key) DO NOTHING`,
  `DO $$ DECLARE r record; BEGIN
     FOR r IN SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
              WHERE contype='c' AND conrelid IN ('appointments'::regclass, 'payments'::regclass)
                AND pg_get_constraintdef(oid) ILIKE '%status%'
     LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname); END LOOP;
   END $$`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS fee_paise BIGINT`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS discount_paise BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS tax_paise BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS amount_paise BIGINT`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'not_required'`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS hold_expires_at TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS instant_deadline TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS first_response_at TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS consultation_started_at TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS escalation_level INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS last_escalated_at TIMESTAMPTZ`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS instant_tried UUID[] NOT NULL DEFAULT '{}'`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS cancelled_by TEXT`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS cancellation_reason TEXT`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS booked_at TIMESTAMPTZ DEFAULT NOW()`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_status TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_id TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_amount BIGINT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_reason TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_attempts INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_error TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_requested_at TIMESTAMPTZ`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS failure_reason TEXT`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS confirmed_via TEXT`,
  `CREATE TABLE IF NOT EXISTS ledger_entries (
     id BIGSERIAL PRIMARY KEY,
     idem_key TEXT UNIQUE NOT NULL,
     appointment_id UUID,
     payment_id UUID,
     doctor_id UUID,
     entry_type TEXT NOT NULL,
     amount_paise BIGINT NOT NULL,
     note TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS ledger_doctor_idx ON ledger_entries (doctor_id, entry_type)`,
  `CREATE TABLE IF NOT EXISTS payment_events (
     id BIGSERIAL PRIMARY KEY,
     event_id TEXT UNIQUE NOT NULL,
     event TEXT NOT NULL,
     payload JSONB,
     received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     processed_at TIMESTAMPTZ,
     error TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS sla_breaches (
     id BIGSERIAL PRIMARY KEY,
     appointment_id UUID UNIQUE NOT NULL,
     doctor_id UUID,
     kind TEXT NOT NULL,
     deadline TIMESTAMPTZ,
     breached_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     escalation_level INTEGER,
     refund_paise BIGINT,
     refund_status TEXT,
     notes TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS doctor_payouts (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     amount_paise BIGINT NOT NULL,
     reference TEXT,
     note TEXT,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,

  // Commission snapshot on each appointment
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS commission_pct NUMERIC(5,2)`,
  `CREATE OR REPLACE FUNCTION set_appointment_commission() RETURNS trigger AS $$
   BEGIN
     IF NEW.commission_pct IS NULL THEN
       SELECT COALESCE(d.commission_accepted_pct, d.commission_pct,
                       (SELECT (value->>'default_pct')::numeric FROM platform_settings WHERE key='commission'), 0)
         INTO NEW.commission_pct FROM doctors d WHERE d.id = NEW.doctor_id;
     END IF;
     RETURN NEW;
   END $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_appointment_commission ON appointments`,
  `CREATE TRIGGER trg_appointment_commission BEFORE INSERT ON appointments
     FOR EACH ROW EXECUTE FUNCTION set_appointment_commission()`,
  // ── Phase 2: connected care ───────────────────────────────────────────────
  `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS appointment_id TEXT`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS plan_credit BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE TABLE IF NOT EXISTS pre_assessments (
     id BIGSERIAL PRIMARY KEY,
     appointment_id UUID NOT NULL UNIQUE,
     patient_id UUID NOT NULL,
     chief_complaint TEXT NOT NULL,
     duration TEXT,
     severity INT,
     symptoms JSONB NOT NULL DEFAULT '[]',
     current_medicines TEXT,
     allergies JSONB NOT NULL DEFAULT '[]',
     vitals JSONB NOT NULL DEFAULT '{}',
     notes TEXT,
     red_flags JSONB NOT NULL DEFAULT '[]',
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS care_plans (
     id BIGSERIAL PRIMARY KEY,
     appointment_id UUID NOT NULL UNIQUE,
     doctor_id UUID NOT NULL,
     patient_id UUID NOT NULL,
     diagnosis TEXT,
     summary TEXT,
     advice TEXT,
     diet TEXT,
     lifestyle TEXT,
     warning_signs TEXT,
     tests JSONB NOT NULL DEFAULT '[]',
     follow_up_date DATE,
     follow_up_reminded BOOLEAN NOT NULL DEFAULT FALSE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS medication_schedules (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     prescription_id TEXT,
     medicine_name TEXT NOT NULL,
     dosage TEXT,
     instructions TEXT,
     times TEXT[] NOT NULL DEFAULT '{}',
     start_date DATE NOT NULL,
     end_date DATE,
     active BOOLEAN NOT NULL DEFAULT TRUE,
     source TEXT NOT NULL DEFAULT 'prescription',
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_medsched_patient ON medication_schedules(patient_id) WHERE active`,
  `CREATE TABLE IF NOT EXISTS medication_doses (
     id BIGSERIAL PRIMARY KEY,
     schedule_id BIGINT NOT NULL REFERENCES medication_schedules(id) ON DELETE CASCADE,
     due_at TIMESTAMPTZ NOT NULL,
     status TEXT NOT NULL DEFAULT 'due',
     reminded_at TIMESTAMPTZ,
     acted_at TIMESTAMPTZ,
     UNIQUE (schedule_id, due_at)
   )`,
  `CREATE TABLE IF NOT EXISTS allergy_overrides (
     id BIGSERIAL PRIMARY KEY,
     prescription_id TEXT,
     doctor_id UUID,
     patient_id UUID,
     warnings JSONB NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // ── Phase 3 ──────────────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS family_members (
     id BIGSERIAL PRIMARY KEY,
     owner_user_id UUID NOT NULL,
     member_user_id UUID NOT NULL UNIQUE,
     relation TEXT NOT NULL DEFAULT 'other',
     consent_type TEXT NOT NULL,
     consent_text TEXT NOT NULL,
     consent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     consent_ip TEXT,
     active BOOLEAN NOT NULL DEFAULT TRUE,
     removed_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_family_owner ON family_members(owner_user_id)`,
  // Family permissions: what the account holder may do for each member beyond booking.
  // scopes: 'records' (health records, prescriptions, reports, insights) and 'medicines' (schedule and doses).
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS scopes TEXT[] NOT NULL DEFAULT '{}'`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS scope_source TEXT`,
  // Members added before permissions existed agreed to "see and manage their health records": keep that, marked as declared.
  `UPDATE family_members SET scope_source = CASE WHEN consent_type='member' THEN 'declared' ELSE 'guardian' END,
     scopes = CASE WHEN consent_type='member' THEN ARRAY['records','medicines'] ELSE scopes END WHERE scope_source IS NULL`,
  `ALTER TABLE family_members ALTER COLUMN scope_source SET DEFAULT 'pending'`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS scopes_updated_at TIMESTAMPTZ`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS member_contact TEXT`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_status TEXT NOT NULL DEFAULT 'none'`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_doc_key TEXT`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_reason TEXT`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_note TEXT`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_requested_at TIMESTAMPTZ`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_reviewed_by UUID`,
  `ALTER TABLE family_members ADD COLUMN IF NOT EXISTS caregiver_reviewed_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS family_consent_requests (
     id BIGSERIAL PRIMARY KEY,
     family_member_id BIGINT NOT NULL,
     token TEXT NOT NULL UNIQUE,
     contact TEXT NOT NULL,
     contact_type TEXT NOT NULL,
     requested_scopes TEXT[] NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'pending',
     otp_hash TEXT,
     otp_expires_at TIMESTAMPTZ,
     otp_attempts INT NOT NULL DEFAULT 0,
     decided_at TIMESTAMPTZ,
     decided_ip TEXT,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '365 days')
   )`,
  `CREATE INDEX IF NOT EXISTS idx_family_consent_member ON family_consent_requests(family_member_id)`,
  `CREATE TABLE IF NOT EXISTS family_access_log (
     id BIGSERIAL PRIMARY KEY,
     owner_user_id UUID NOT NULL,
     member_user_id UUID NOT NULL,
     area TEXT NOT NULL,
     detail TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_family_access ON family_access_log(member_user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS vaccinations (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     vaccine_key TEXT,
     name TEXT NOT NULL,
     dose TEXT,
     due_date DATE,
     given_date DATE,
     status TEXT NOT NULL DEFAULT 'due',
     provider TEXT,
     batch TEXT,
     notes TEXT,
     source TEXT NOT NULL DEFAULT 'manual',
     reminded_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_vaccination_schedule ON vaccinations(patient_id, vaccine_key) WHERE vaccine_key IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS emergency_profiles (
     patient_id UUID PRIMARY KEY,
     contacts JSONB NOT NULL DEFAULT '[]',
     notes TEXT,
     organ_donor BOOLEAN,
     card_enabled BOOLEAN NOT NULL DEFAULT FALSE,
     card_token TEXT UNIQUE,
     updated_by UUID,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS followup_checkins (
     id BIGSERIAL PRIMARY KEY,
     appointment_id UUID NOT NULL,
     patient_id UUID NOT NULL,
     doctor_id UUID NOT NULL,
     seq INT NOT NULL DEFAULT 1,
     due_at TIMESTAMPTZ NOT NULL,
     status TEXT NOT NULL DEFAULT 'scheduled',
     sent_at TIMESTAMPTZ,
     answered_at TIMESTAMPTZ,
     answered_by UUID,
     response JSONB,
     escalation TEXT,
     rule_reasons TEXT,
     guidance JSONB,
     doctor_summary TEXT,
     model TEXT,
     doctor_seen_at TIMESTAMPTZ,
     doctor_note TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     UNIQUE (appointment_id, seq)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_checkins_due ON followup_checkins(status, due_at)`,
  `CREATE INDEX IF NOT EXISTS idx_checkins_doctor ON followup_checkins(doctor_id, status, answered_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_checkins_patient ON followup_checkins(patient_id, status)`,
  `ALTER TABLE patients ADD COLUMN IF NOT EXISTS checkins_enabled BOOLEAN NOT NULL DEFAULT TRUE`,
  `CREATE TABLE IF NOT EXISTS doctor_ai_runs (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     appointment_id UUID,
     kind TEXT NOT NULL,
     model TEXT,
     input_tokens INT,
     output_tokens INT,
     input JSONB,
     output JSONB,
     applied JSONB,
     applied_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_doctor_ai_runs ON doctor_ai_runs(doctor_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_doctor_ai_runs_appt ON doctor_ai_runs(appointment_id, kind)`,
  `CREATE TABLE IF NOT EXISTS health_readings (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     kind TEXT NOT NULL,
     value NUMERIC NOT NULL,
     value2 NUMERIC,
     context TEXT,
     note TEXT,
     taken_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     source TEXT NOT NULL DEFAULT 'manual',
     source_ref TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_readings_patient ON health_readings(patient_id, kind, taken_at DESC)`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS slot_minutes INT NOT NULL DEFAULT 30`,
  `CREATE TABLE IF NOT EXISTS doctor_time_off (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     off_date DATE NOT NULL,
     from_time TIME,
     to_time TIME,
     reason TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_timeoff_doctor ON doctor_time_off(doctor_id, off_date)`,
  `CREATE TABLE IF NOT EXISTS complaints (
     id BIGSERIAL PRIMARY KEY,
     ref TEXT NOT NULL UNIQUE,
     user_id UUID NOT NULL,
     role TEXT NOT NULL,
     appointment_id UUID,
     category TEXT NOT NULL,
     subject TEXT NOT NULL,
     description TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'open',
     priority TEXT NOT NULL DEFAULT 'normal',
     ack_due_at TIMESTAMPTZ NOT NULL,
     resolve_due_at TIMESTAMPTZ NOT NULL,
     first_response_at TIMESTAMPTZ,
     resolved_at TIMESTAMPTZ,
     rating INT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS complaint_messages (
     id BIGSERIAL PRIMARY KEY,
     complaint_id BIGINT NOT NULL REFERENCES complaints(id) ON DELETE CASCADE,
     author_id UUID NOT NULL,
     author_role TEXT NOT NULL,
     body TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS app_feedback (
     id BIGSERIAL PRIMARY KEY,
     user_id UUID NOT NULL,
     role TEXT NOT NULL,
     score INT NOT NULL,
     comment TEXT,
     page TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  /* ── Admin console: staff types, ticketing, monitoring ── */
  // Staff type for admin logins. Existing admins become super admins.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_role TEXT`,
  `UPDATE users SET staff_role='super_admin' WHERE role='admin' AND staff_role IS NULL`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated_reason TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_ref TEXT`,
  // Credential renewal: when a doctor's registration / practice licence must be renewed.
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS license_valid_until DATE`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS gender TEXT`, // optional; patients may filter by it
  // Ticket ownership, team, resolution
  `ALTER TABLE complaints ADD COLUMN IF NOT EXISTS owner_id UUID`,
  `ALTER TABLE complaints ADD COLUMN IF NOT EXISTS team TEXT NOT NULL DEFAULT 'support'`,
  `ALTER TABLE complaints ADD COLUMN IF NOT EXISTS resolution TEXT`,
  `ALTER TABLE complaints ADD COLUMN IF NOT EXISTS resolution_code TEXT`,
  `ALTER TABLE complaints ADD COLUMN IF NOT EXISTS escalated BOOLEAN NOT NULL DEFAULT FALSE`,
  `UPDATE complaints SET team='clinical' WHERE category IN ('doctor','prescription') AND team='support' AND NOT EXISTS (SELECT 1 FROM platform_settings WHERE key='tickets_backfilled')`,
  `UPDATE complaints SET team='finance' WHERE category IN ('payment','refund') AND team='support' AND NOT EXISTS (SELECT 1 FROM platform_settings WHERE key='tickets_backfilled')`,
  `INSERT INTO platform_settings (key, value) VALUES ('tickets_backfilled', 'true') ON CONFLICT (key) DO NOTHING`,
  `ALTER TABLE complaint_messages ADD COLUMN IF NOT EXISTS is_internal BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE TABLE IF NOT EXISTS complaint_events (
     id BIGSERIAL PRIMARY KEY,
     complaint_id BIGINT NOT NULL REFERENCES complaints(id) ON DELETE CASCADE,
     actor_id UUID,
     actor_role TEXT,
     action TEXT NOT NULL,
     from_value TEXT,
     to_value TEXT,
     note TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS complaint_events_c_idx ON complaint_events (complaint_id, id)`,
  // Every staff action (and every clinical-record view) is recorded here.
  `CREATE TABLE IF NOT EXISTS staff_audit (
     id BIGSERIAL PRIMARY KEY,
     actor_id UUID NOT NULL,
     staff_role TEXT,
     action TEXT NOT NULL,
     resource_type TEXT,
     resource_id TEXT,
     reason TEXT,
     detail JSONB,
     ip TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS staff_audit_created_idx ON staff_audit (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS veda_usage (
     id BIGSERIAL PRIMARY KEY,
     user_id UUID,
     endpoint TEXT NOT NULL,
     model TEXT,
     ok BOOLEAN NOT NULL,
     error TEXT,
     emergency BOOLEAN NOT NULL DEFAULT FALSE,
     emergency_reason TEXT,
     tools TEXT,
     input_tokens INT NOT NULL DEFAULT 0,
     output_tokens INT NOT NULL DEFAULT 0,
     latency_ms INT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS veda_usage_created_idx ON veda_usage (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS api_errors (
     id BIGSERIAL PRIMARY KEY,
     method TEXT, path TEXT, status INT, code TEXT, message TEXT,
     user_id UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS api_errors_created_idx ON api_errors (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS content_items (
     id BIGSERIAL PRIMARY KEY,
     kind TEXT NOT NULL,
     title TEXT NOT NULL,
     body TEXT,
     image_url TEXT,
     link_url TEXT,
     audience TEXT NOT NULL DEFAULT 'all',
     tags TEXT,
     is_published BOOLEAN NOT NULL DEFAULT FALSE,
     reviewed_by UUID,
     reviewed_at TIMESTAMPTZ,
     sort_order INT NOT NULL DEFAULT 0,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS notification_broadcasts (
     id BIGSERIAL PRIMARY KEY,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     audience TEXT NOT NULL,
     channels TEXT NOT NULL,
     recipients INT NOT NULL DEFAULT 0,
     results JSONB,
     sent_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS marketing_campaigns (
     id BIGSERIAL PRIMARY KEY,
     name TEXT NOT NULL,
     code TEXT NOT NULL UNIQUE,
     channel TEXT,
     start_date DATE,
     end_date DATE,
     budget_paise BIGINT NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'active',
     notes TEXT,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // Veda: health-record consent, what it opened, and reply feedback.
  `CREATE TABLE IF NOT EXISTS veda_consents (
     user_id UUID PRIMARY KEY,
     granted_at TIMESTAMPTZ,
     granted_by UUID,
     revoked_at TIMESTAMPTZ
   )`,
  `CREATE TABLE IF NOT EXISTS veda_access_log (
     id BIGSERIAL PRIMARY KEY,
     user_id UUID NOT NULL,
     actor_user_id UUID NOT NULL,
     action TEXT NOT NULL,
     ref_type TEXT,
     ref_ids TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_veda_access_user ON veda_access_log(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS veda_feedback (
     id BIGSERIAL PRIMARY KEY,
     user_id UUID,
     rating TEXT NOT NULL,
     reply_excerpt TEXT,
     comment TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // ── Health intelligence ───────────────────────────────────────────────
  // AI reading of one uploaded report, and the values it found.
  `CREATE TABLE IF NOT EXISTS report_analyses (
     record_id UUID PRIMARY KEY,
     patient_id UUID NOT NULL,
     status TEXT NOT NULL DEFAULT 'done',
     report_date DATE,
     lab_name TEXT,
     summary TEXT,
     notable JSONB NOT NULL DEFAULT '[]',
     escalation TEXT NOT NULL DEFAULT 'none',
     escalation_reasons JSONB NOT NULL DEFAULT '[]',
     model TEXT,
     error TEXT,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_report_analyses_patient ON report_analyses(patient_id)`,
  `CREATE TABLE IF NOT EXISTS report_values (
     id BIGSERIAL PRIMARY KEY,
     record_id UUID NOT NULL,
     patient_id UUID NOT NULL,
     biomarker_key TEXT,
     name TEXT NOT NULL,
     value NUMERIC,
     value_text TEXT,
     unit TEXT,
     ref_low NUMERIC,
     ref_high NUMERIC,
     ref_text TEXT,
     flag TEXT,
     escalation TEXT,
     report_date DATE
   )`,
  `CREATE INDEX IF NOT EXISTS idx_report_values_patient ON report_values(patient_id, biomarker_key, report_date)`,
  `CREATE INDEX IF NOT EXISTS idx_report_values_record ON report_values(record_id)`,
  // AI health summaries: the patient's own, and doctor-ready versions for a consultation.
  `CREATE TABLE IF NOT EXISTS health_summaries (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     kind TEXT NOT NULL DEFAULT 'patient',
     appointment_id UUID,
     content JSONB NOT NULL,
     inputs JSONB,
     patient_note TEXT,
     model TEXT,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     shared_at TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS idx_health_summaries_patient ON health_summaries(patient_id, kind, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS patient_conditions (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     name TEXT NOT NULL,
     condition_key TEXT,
     status TEXT NOT NULL DEFAULT 'active',
     since DATE,
     source TEXT NOT NULL DEFAULT 'self',
     targets JSONB NOT NULL DEFAULT '{}',
     notes TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_patient_conditions ON patient_conditions(patient_id)`,
  // Patient-controlled sharing of records with doctors, and every doctor view.
  `ALTER TABLE patients ADD COLUMN IF NOT EXISTS auto_share BOOLEAN NOT NULL DEFAULT TRUE`,
  `CREATE TABLE IF NOT EXISTS record_shares (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     doctor_id UUID NOT NULL,
     scope TEXT NOT NULL DEFAULT 'all',
     record_ids UUID[],
     summary_id BIGINT,
     expires_at TIMESTAMPTZ,
     created_by UUID,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     revoked_at TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS idx_record_shares ON record_shares(patient_id, doctor_id)`,
  `CREATE TABLE IF NOT EXISTS record_access_log (
     id BIGSERIAL PRIMARY KEY,
     patient_id UUID NOT NULL,
     record_id UUID,
     doctor_id UUID,
     user_id UUID,
     action TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_record_access_patient ON record_access_log(patient_id, created_at DESC)`,
  // ── Doctor workspace ──────────────────────────────────────────────────
  // Structured consultation record (EMR); one per appointment.
  `CREATE TABLE IF NOT EXISTS emr_notes (
     id BIGSERIAL PRIMARY KEY,
     appointment_id UUID NOT NULL UNIQUE,
     doctor_id UUID NOT NULL,
     patient_id UUID NOT NULL,
     template TEXT NOT NULL,
     data JSONB NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'draft',
     finalized_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_emr_patient ON emr_notes(patient_id, created_at DESC)`,
  // The doctor's own medicine catalogue (grows as they prescribe) and saved prescription sets.
  `CREATE TABLE IF NOT EXISTS doctor_medicines (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     name TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'medicine',
     dosage TEXT, frequency TEXT, duration_days INT, instructions TEXT,
     extra JSONB NOT NULL DEFAULT '{}',
     use_count INT NOT NULL DEFAULT 0,
     last_used_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_medicine ON doctor_medicines(doctor_id, lower(name))`,
  `CREATE TABLE IF NOT EXISTS rx_templates (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     name TEXT NOT NULL,
     items JSONB NOT NULL DEFAULT '[]',
     advice TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // Follow-up plans the doctor creates and tracks.
  `CREATE TABLE IF NOT EXISTS follow_ups (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     patient_id UUID NOT NULL,
     appointment_id UUID,
     due_date DATE NOT NULL,
     reason TEXT,
     instructions TEXT,
     status TEXT NOT NULL DEFAULT 'planned',
     booked_appointment_id UUID,
     reminded BOOLEAN NOT NULL DEFAULT FALSE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_follow_ups_doctor ON follow_ups(doctor_id, status, due_date)`,
  // Credentials: each qualification / registration / licence verified separately, with expiry and periodic review.
  `CREATE TABLE IF NOT EXISTS doctor_credentials (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     kind TEXT NOT NULL,
     title TEXT NOT NULL,
     issuer TEXT,
     number TEXT,
     issued_on DATE,
     valid_until DATE,
     document_key TEXT,
     status TEXT NOT NULL DEFAULT 'pending',
     review_note TEXT,
     verified_by UUID,
     verified_at TIMESTAMPTZ,
     next_review_at DATE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_credentials_doctor ON doctor_credentials(doctor_id)`,
  `CREATE TABLE IF NOT EXISTS credential_events (
     id BIGSERIAL PRIMARY KEY,
     doctor_id UUID NOT NULL,
     credential_id BIGINT,
     action TEXT NOT NULL,
     actor_id UUID,
     note TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_credential_events_doctor ON credential_events(doctor_id, created_at DESC)`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS governance_status TEXT NOT NULL DEFAULT 'ok'`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS governance_note TEXT`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS signature_key TEXT`,
  `ALTER TABLE doctors ADD COLUMN IF NOT EXISTS clinic_address TEXT`,
  // Prescriptions: system-aware items, advice, and a public verification code + content hash for the PDF.
  `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS diagnosis TEXT`,
  `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS advice TEXT`,
  `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS follow_up_date DATE`,
  `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS verify_code TEXT`,
  `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS content_hash TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_prescription_verify ON prescriptions(verify_code) WHERE verify_code IS NOT NULL`,
  `ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'medicine'`,
  `ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS extra JSONB NOT NULL DEFAULT '{}'`,
  // Calendar: availability per consultation type, and kinds of time off.
  `ALTER TABLE doctor_availability ADD COLUMN IF NOT EXISTS consult_types TEXT[]`,
  `ALTER TABLE doctor_time_off ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'leave'`,
  `CREATE TABLE IF NOT EXISTS chat_reads (
     user_id UUID NOT NULL,
     appointment_id UUID NOT NULL,
     last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (user_id, appointment_id)
   )`,
];

export async function ensureSchema() {
  for (const sql of STATEMENTS) {
    try { await query(sql); }
    catch (e: any) { logger.error('Schema step failed', { sql: sql.slice(0, 80), error: e?.message }); }
  }
  await allowPaymentStatuses();
  await allowStatusValues();
  await addMissingColumns();
  logger.info('Schema check complete');
}

/** Every payment state the billing code writes. */
const PAYMENT_STATES = ['pending', 'created', 'captured', 'paid', 'failed', 'refunded', 'partially_refunded', 'not_required',
  'unpaid', 'expired', 'not_charged', 'refund_pending', 'refund_failed'];

/**
 * Older databases store payments.status / appointments.payment_status as a Postgres enum that predates
 * free bookings and refunds, so writes like 'not_required' fail. Add any missing values (one statement each,
 * outside a transaction, as Postgres requires). Text columns need nothing.
 */
async function allowPaymentStatuses() {
  try {
    const types = await query<{ udt_name: string }>(
      `SELECT DISTINCT udt_name FROM information_schema.columns
       WHERE data_type = 'USER-DEFINED' AND table_schema = current_schema()
         AND ((table_name = 'payments' AND column_name = 'status') OR (table_name = 'appointments' AND column_name = 'payment_status'))`);
    for (const { udt_name } of types) {
      if (!/^[a-z_][a-z0-9_]*$/.test(udt_name)) continue;
      for (const v of PAYMENT_STATES) {
        try { await query(`ALTER TYPE ${udt_name} ADD VALUE IF NOT EXISTS '${v}'`); }
        catch (e: any) { logger.error('Could not add payment state', { type: udt_name, value: v, error: e?.message }); }
      }
    }
  } catch (e: any) { logger.error('Payment state check failed', { error: e?.message }); }
}

/** Status columns that older databases keep as Postgres enums, with every value the code uses. */
const STATUS_VALUES: [string, string, string[]][] = [
  ['appointments', 'status', ['pending', 'requested', 'booked', 'pending_payment', 'confirmed', 'accepted', 'ongoing', 'in_progress', 'completed', 'cancelled', 'no_show', 'expired', 'declined', 'rescheduled', 'missed']],
  ['doctors', 'profile_status', ['draft', 'incomplete', 'pending', 'under_review', 'verified', 'active', 'rejected', 'suspended', 'terminated']],
  ['payments', 'refund_status', ['requested', 'pending', 'processing', 'processed', 'refunded', 'paid', 'failed']],
  ['appointments', 'consult_type', ['video', 'phone', 'chat', 'in_person']],
];

/** Adds any missing enum values (one statement each, outside a transaction). Text columns need nothing. */
async function allowStatusValues() {
  for (const [table, column, values] of STATUS_VALUES) {
    try {
      const [col] = await query<{ udt_name: string }>(
        `SELECT udt_name FROM information_schema.columns WHERE data_type='USER-DEFINED' AND table_schema=current_schema() AND table_name=$1 AND column_name=$2`, [table, column]);
      if (!col || !/^[a-z_][a-z0-9_]*$/.test(col.udt_name)) continue;
      for (const v of values) {
        try { await query(`ALTER TYPE ${col.udt_name} ADD VALUE IF NOT EXISTS '${v}'`); }
        catch (e: any) { logger.error('Could not add status value', { type: col.udt_name, value: v, error: e?.message }); }
      }
    } catch (e: any) { logger.error('Status value check failed', { table, column, error: e?.message }); }
  }
}

/** Columns the code reads that some older tables were created without. Each is skipped if the table doesn't exist. */
const COLUMNS: [string, string][] = [
  ['notifications', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['appointments', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['appointments', 'accepted_at TIMESTAMPTZ'],
  ['appointments', 'cancellation_reason TEXT'],
  ['reviews', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['complaints', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['ledger_entries', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['doctor_payouts', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['doctor_questions', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['chat_messages', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['health_readings', 'taken_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['patient_records', 'category TEXT'],
  ['patient_records', 'test_name TEXT'],
  ['patient_records', 'report_date DATE'],
  ['patient_records', 'notes TEXT'],
  ['patient_records', 'file_name TEXT'],
  ['patient_records', 'file_size BIGINT'],
  ['patient_records', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
];
async function addMissingColumns() {
  for (const [table, def] of COLUMNS) {
    try {
      const [t] = await query<{ n: string | null }>(`SELECT to_regclass($1) AS n`, [table]);
      if (!t?.n) continue;
      await query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${def}`);
    } catch (e: any) { logger.error('Could not add column', { table, def, error: e?.message }); }
  }
}

/** Commission the doctor is currently offered: their override, else the platform default. */
export const EFFECTIVE_PCT_SQL =
  `COALESCE(d.commission_pct, (SELECT (value->>'default_pct')::numeric FROM platform_settings WHERE key='commission'), 0)`;
