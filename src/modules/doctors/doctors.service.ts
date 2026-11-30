import { query, queryOne } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import { getPagination } from '../../utils/pagination';
import { Request } from 'express';
import { practiceRules } from './practice';

/** What patients see about a doctor's scope and registration. */
async function withPractice<T extends Record<string, any>>(rows: T[]) {
  const rules = await practiceRules().catch(() => ({} as any));
  return rows.map(r => {
    const rule = rules[String(r.medical_system || '').toLowerCase()];
    return { ...r, practice: rule ? { title: rule.title, medical_practitioner: rule.medical_practitioner, scope: rule.note, councils: rule.councils } : null };
  });
}
// Never sent to the public: internal governance, signature and contact fields.
const PRIVATE_FIELDS = ['signature_key', 'governance_note', 'email', 'phone', 'commission_pct', 'commission_accepted_pct', 'bank_account', 'pan', 'gstin', 'verification_notes'];

/** The doctor's next open slot in the coming 14 days, as India-time text 'YYYY-MM-DDTHH:MI', or NULL. */
const NEXT_SLOT_SQL = `(
  SELECT to_char(dd.day + da.slot_start, 'YYYY-MM-DD"T"HH24:MI')
  FROM generate_series((NOW() AT TIME ZONE 'Asia/Kolkata')::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date + 13, INTERVAL '1 day') AS dd(day)
  JOIN doctor_availability da ON da.doctor_id = d.id AND da.is_active = TRUE AND da.day_of_week = EXTRACT(DOW FROM dd.day)::int
  WHERE (dd.day + da.slot_start) > (NOW() AT TIME ZONE 'Asia/Kolkata')
    AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.doctor_id = d.id AND a.appt_date = dd.day::date AND a.appt_time = da.slot_start
                      AND a.status NOT IN ('cancelled','no_show') AND NOT (a.status = 'pending_payment' AND a.hold_expires_at < NOW()))
    AND NOT EXISTS (SELECT 1 FROM doctor_time_off o WHERE o.doctor_id = d.id AND o.off_date = dd.day::date
                      AND (o.from_time IS NULL OR (da.slot_start >= o.from_time AND da.slot_start < o.to_time)))
  ORDER BY 1 LIMIT 1)`;

export const DoctorsService = {
  async search(req: Request) {
    const { page, limit, offset } = getPagination(req);
    const { medical_system, city, consult_type, language, min_rating, max_fee, experience_min, sort, q, specialization, gender, available } = req.query as Record<string, string | undefined>;

    // Only doctors who can actually be booked are listed.
    const conditions: string[] = ['u.is_active = TRUE', `d.profile_status = 'verified'`, `COALESCE(d.governance_status, 'ok') <> 'suspended'`];
    const params: unknown[] = [];
    let p = 1;

    if (medical_system) { conditions.push(`d.medical_system = $${p++}`); params.push(medical_system); }
    if (city)           { conditions.push(`d.city ILIKE $${p++}`);        params.push(`%${city}%`); }
    if (language)       { conditions.push(`EXISTS (SELECT 1 FROM unnest(d.languages) l WHERE l ILIKE $${p++})`); params.push(language); }
    if (min_rating)     { conditions.push(`d.avg_rating >= $${p++}`);     params.push(Number(min_rating)); }
    if (experience_min) { conditions.push(`d.experience_years >= $${p++}`); params.push(Number(experience_min)); }
    if (gender && ['male', 'female', 'other'].includes(gender)) { conditions.push(`d.gender = $${p++}`); params.push(gender); }
    if (specialization) { conditions.push(`d.specialization ILIKE $${p++}`); params.push(`%${specialization}%`); }
    if (q && q.trim()) {
      conditions.push(`(u.full_name ILIKE $${p} OR d.specialization ILIKE $${p} OR d.degree ILIKE $${p} OR d.medical_system ILIKE $${p} OR d.city ILIKE $${p} OR d.bio ILIKE $${p})`);
      params.push(`%${q.trim().slice(0, 80)}%`); p++;
    }
    if (max_fee) {
      conditions.push(`EXISTS (SELECT 1 FROM consultation_fees cf WHERE cf.doctor_id = d.id AND cf.fee_amount <= $${p++})`);
      params.push(Number(max_fee));
    }
    if (consult_type) {
      conditions.push(`EXISTS (SELECT 1 FROM consultation_fees cf WHERE cf.doctor_id = d.id AND cf.consult_type = $${p++})`);
      params.push(consult_type);
    }

    const orderMap: Record<string, string> = {
      rating: 'avg_rating DESC NULLS LAST, total_reviews DESC NULLS LAST',
      fee_asc: 'min_fee ASC NULLS LAST',
      fee_desc: 'min_fee DESC NULLS LAST',
      experience: 'experience_years DESC NULLS LAST',
      soonest: 'next_slot ASC NULLS LAST',
    };
    const orderBy = orderMap[sort as string] || 'avg_rating DESC NULLS LAST, total_reviews DESC NULLS LAST';

    // Availability window, measured in India time.
    const availWhere = available === 'today' ? `WHERE left(next_slot, 10)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`
      : available === 'tomorrow' ? `WHERE left(next_slot, 10)::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date + 1`
      : available === 'week' ? `WHERE next_slot IS NOT NULL` : '';

    const rows = await query<any>(
      `SELECT *, COUNT(*) OVER()::int AS total_count FROM (
         SELECT d.id, u.full_name, u.avatar_url, d.medical_system, d.degree, d.gender,
                d.specialization, d.experience_years, d.city, d.languages, d.bio,
                d.avg_rating, d.total_reviews, d.profile_status, d.reg_body,
                (SELECT ARRAY_AGG(DISTINCT cf.consult_type::text) FROM consultation_fees cf WHERE cf.doctor_id = d.id) AS consult_types,
                (SELECT MIN(cf.fee_amount) FROM consultation_fees cf WHERE cf.doctor_id = d.id) AS min_fee,
                (SELECT COUNT(DISTINCT a.patient_id)::int FROM appointments a WHERE a.doctor_id = d.id AND a.status = 'completed') AS patients_count,
                ${NEXT_SLOT_SQL} AS next_slot
         FROM doctors d
         JOIN users u ON u.id = d.user_id
         WHERE ${conditions.join(' AND ')}
       ) x ${availWhere}
       ORDER BY ${orderBy}
       LIMIT $${p++} OFFSET $${p++}`,
      [...params, limit, offset]
    );
    const total = rows[0]?.total_count ?? 0;
    if (!rows.length && offset > 0) {
      const [c] = await query<any>(`SELECT COUNT(*)::int AS n FROM (SELECT ${NEXT_SLOT_SQL} AS next_slot FROM doctors d JOIN users u ON u.id = d.user_id WHERE ${conditions.join(' AND ')}) x ${availWhere}`, params);
      return { rows, total: c?.n ?? 0, page, limit };
    }
    return { rows: await withPractice(rows.map(({ total_count, ...r }) => r)), total, page, limit };
  },

  async getById(doctorId: string) {
    const doctor = await queryOne(
      `SELECT d.*, u.full_name, u.email, u.avatar_url,
              (SELECT COUNT(DISTINCT a.patient_id)::int FROM appointments a WHERE a.doctor_id = d.id AND a.status = 'completed') AS patients_count,
              ${NEXT_SLOT_SQL} AS next_slot,
              ARRAY_AGG(DISTINCT cf.consult_type::text) AS consult_types,
              JSON_AGG(DISTINCT jsonb_build_object('type', cf.consult_type, 'fee', cf.fee_amount)) AS fees
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       LEFT JOIN consultation_fees cf ON cf.doctor_id = d.id
       WHERE d.id = $1 AND u.is_active = TRUE
       GROUP BY d.id, u.full_name, u.email, u.avatar_url`,
      [doctorId]
    );
    if (!doctor) throw new AppError(404, 'DOCTOR_NOT_FOUND', 'Doctor not found.');
    const out: any = { ...doctor };
    for (const k of PRIVATE_FIELDS) delete out[k];
    for (const k of Object.keys(out)) if (/_key$|_url_private$|token/i.test(k)) delete out[k];
    // Verified qualifications and registrations, so patients can see who they are consulting.
    out.credentials = await query<any>(
      `SELECT kind, title, issuer, number, valid_until, verified_at FROM doctor_credentials
       WHERE doctor_id=$1 AND status='verified' ORDER BY CASE kind WHEN 'registration' THEN 0 WHEN 'qualification' THEN 1 ELSE 2 END, title`, [doctorId])
      .then(r => r.map(c => ({ ...c, number: c.number ? String(c.number).replace(/.(?=.{4})/g, '•') : null, valid_until: c.valid_until ? new Date(new Date(c.valid_until).getTime() + 330 * 60000).toISOString().slice(0, 10) : null })))
      .catch(() => []);
    out.registration_status = out.governance_status === 'suspended' ? 'suspended' : out.governance_status === 'review' ? 'under_review' : out.profile_status === 'verified' || out.is_verified ? 'verified' : 'pending';
    const [withP] = await withPractice([out]);
    return withP;
  },

  async getAvailability(doctorId: string, date: string, type?: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) date = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
    const slots = await query<any>(
      `SELECT da.slot_start, da.slot_end, da.consult_types::text AS consult_types,
              EXISTS (
                SELECT 1 FROM appointments a
                WHERE a.doctor_id = $1 AND a.appt_date = $2
                  AND a.appt_time = da.slot_start
                  AND a.status NOT IN ('cancelled','no_show')
                  AND NOT (a.status = 'pending_payment' AND a.hold_expires_at < NOW())
              ) AS is_booked
       FROM doctor_availability da
       WHERE da.doctor_id = $1 AND da.day_of_week = $3 AND da.is_active = TRUE
       ORDER BY da.slot_start`,
      [doctorId, date, dayOfWeek]
    );
    // Days or hours off, and times already past today (IST), are not bookable.
    const off = await query<any>('SELECT from_time::text, to_time::text FROM doctor_time_off WHERE doctor_id=$1 AND off_date=$2', [doctorId, date]).catch(() => []);
    const nowIst = new Date(Date.now() + 330 * 60000);
    const isToday = nowIst.toISOString().slice(0, 10) === date;
    const nowHHMM = nowIst.toISOString().slice(11, 16);
    const available_slots = slots.filter(s => {
      const t = String(s.slot_start).slice(0, 5);
      if (off.some((o: any) => !o.from_time || (t >= o.from_time.slice(0, 5) && t < o.to_time.slice(0, 5)))) return false;
      if (isToday && t <= nowHHMM) return false;
      // A range can be limited to certain consultation types (null = all types).
      if (type && s.consult_types && !String(s.consult_types).replace(/[{}"]/g, '').split(',').includes(type)) return false;
      return true;
    }).map(s => ({ ...s, consult_types: s.consult_types ? String(s.consult_types).replace(/[{}"]/g, '').split(',').filter(Boolean) : null }));
    return { doctor_id: doctorId, date, day_off: off.some((o: any) => !o.from_time), available_slots };
  },

  async updateProfile(doctorId: string, body: Record<string, unknown>) {
    const { bio, specialization, city, languages, experience_years, medical_system, degree, reg_number, reg_body, consult_types, gender } = body;
    const g = ['male', 'female', 'other'].includes(String(gender)) ? String(gender) : gender === '' ? '' : null;
    await query(
      `UPDATE doctors SET bio=$1, specialization=$2, city=$3, languages=$4,
       experience_years=$5, medical_system=COALESCE($6, medical_system),
       degree=COALESCE($7, degree), reg_number=COALESCE($8, reg_number),
       reg_body=COALESCE($9, reg_body), gender=CASE WHEN $11::text IS NULL THEN gender ELSE NULLIF($11::text, '') END, updated_at=NOW() WHERE id=$10`,
      [bio, specialization, city, languages, experience_years, medical_system, degree, reg_number, reg_body, doctorId, g]
    );
    return this.getMyProfile(doctorId);
  },

  async getDashboard(doctorId: string) {
    const [stats] = await query(
      `SELECT
         COUNT(*) FILTER (WHERE status='completed') AS total_consultations,
         COUNT(*) FILTER (WHERE status='booked' AND appt_date = CURRENT_DATE) AS today_appointments,
         COUNT(*) FILTER (WHERE status='booked' AND appt_date > CURRENT_DATE) AS upcoming_appointments
       FROM appointments WHERE doctor_id = $1`,
      [doctorId]
    );
    const upcoming = await query(
      `SELECT a.id, a.appt_date, a.appt_time, a.consult_type, a.status,
              u.full_name AS patient_name, u.avatar_url AS patient_avatar
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN users u ON u.id = p.user_id
       WHERE a.doctor_id = $1 AND a.appt_date >= CURRENT_DATE AND a.status = 'booked'
       ORDER BY a.appt_date, a.appt_time LIMIT 10`,
      [doctorId]
    );
    return { stats, upcoming };
  },

  async getMyProfile(doctorId: string) {
    const { query, queryOne } = await import('../../config/database');
    const doctor = await queryOne(
      `SELECT d.*, u.full_name, u.email, u.avatar_url,
              (SELECT COUNT(DISTINCT a.patient_id)::int FROM appointments a WHERE a.doctor_id = d.id AND a.status = 'completed') AS patients_count,
              ${NEXT_SLOT_SQL} AS next_slot,
              ARRAY_AGG(DISTINCT cf.consult_type::text) FILTER (WHERE cf.consult_type IS NOT NULL) AS consult_types,
              JSON_AGG(DISTINCT jsonb_build_object('type', cf.consult_type, 'fee', cf.fee_amount)) FILTER (WHERE cf.consult_type IS NOT NULL) AS fees
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       LEFT JOIN consultation_fees cf ON cf.doctor_id = d.id
       WHERE d.id = $1
       GROUP BY d.id, u.full_name, u.email, u.avatar_url`,
      [doctorId]
    );
    return doctor;
  },

  async updateFees(doctorId: string, body: { consult_type: string; fee_amount: number; currency: string }) {
    const { query } = await import('../../config/database');
    await query(
      `INSERT INTO consultation_fees (doctor_id, consult_type, fee_amount, currency)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (doctor_id, consult_type) DO UPDATE SET fee_amount=$3, currency=$4`,
      [doctorId, body.consult_type, body.fee_amount, body.currency || 'INR']
    );
    return { success: true };
  },

  async addAvailability(doctorId: string, body: { day_of_week: number; slot_start: string; slot_end: string }) {
    const { query } = await import('../../config/database');
    await query(
      `INSERT INTO doctor_availability (doctor_id, day_of_week, slot_start, slot_end, is_active)
       VALUES ($1, $2, $3, $4, TRUE)
       ON CONFLICT (doctor_id, day_of_week, slot_start) DO NOTHING`,
      [doctorId, body.day_of_week, body.slot_start, body.slot_end]
    );
    return { success: true };
  },

};