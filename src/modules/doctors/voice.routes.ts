import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { query } from '../../config/database';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { redis } from '../../config/redis';
import { DoctorsService } from './doctors.service';
import { structured } from '../intelligence/ai';

/* ──────────────────────────────────────────────────────────────────────────
   Voice / natural-language doctor search. The patient says what they need in
   any Indian language ("2 din se bukhar, Hindi bolne wali lady doctor, aaj shaam
   video par"); Veda turns it into search filters, we run the normal doctor search,
   and loosen filters one by one if nothing matches. Emergencies are caught first.
   ────────────────────────────────────────────────────────────────────────── */

const router = Router();
router.use(authenticate);

const SYSTEMS = ['allopathy', 'homeopathy', 'ayurveda', 'yoga', 'naturopathy', 'unani'];
const LANGS = ['English', 'Hindi', 'Marathi', 'Bengali', 'Tamil', 'Telugu', 'Gujarati', 'Kannada', 'Malayalam', 'Punjabi', 'Odia', 'Urdu', 'Assamese'];
const EMERGENCY = /\b(chest pain|heart attack|can'?t breathe|cannot breathe|not breathing|unconscious|seizure|stroke|severe bleeding|suicid|poison|snake ?bite|accident)\b|सीने में (तेज़ )?दर्द|साँस नहीं|सांस नहीं|बेहोश|दौरा|आत्महत्या|ज़हर|जहर|हार्ट अटैक|\b(seene? (me|mein) (tez )?dard|saa?ns nahi|behosh|daura pad|zeher kha)/i;

const PARSE_TOOL = {
  name: 'doctor_search_query', description: 'Turn the request into doctor search filters.',
  input_schema: { type: 'object', properties: {
    emergency: { type: 'boolean', description: 'true if the person describes a possible emergency (chest pain, breathing difficulty, stroke signs, unconsciousness, severe bleeding, seizure, poisoning, suicidal thoughts).' },
    emergency_reason: { type: 'string' },
    medical_system: { type: ['string', 'null'], enum: [...SYSTEMS, null], description: 'Only if they asked for a system (e.g. "ayurvedic doctor", "homeopath"), or the request clearly fits one (yoga therapy). Otherwise null — most symptoms fit allopathy but do not force it.' },
    specialization: { type: ['string', 'null'], description: 'One specialty keyword as commonly written on Indian doctor profiles: General Physician, Dermatology, Paediatrics, Gynaecology, Orthopaedics, ENT, Psychiatry, Cardiology, Gastroenterology, Endocrinology, Neurology, Pulmonology, Urology, Nephrology, Ophthalmology, Dentistry, Dietetics, Physiotherapy, Sexology. Null when a general physician is fine.' },
    symptoms: { type: 'array', items: { type: 'string' }, description: 'Symptoms or concern in English, short.' },
    language: { type: ['string', 'null'], enum: [...LANGS, null], description: 'Language the doctor should speak, only if asked for.' },
    consult_type: { type: ['string', 'null'], enum: ['video', 'audio', 'chat', null] },
    available: { type: ['string', 'null'], enum: ['today', 'tomorrow', 'week', null], description: 'today for "now/today/tonight/aaj", tomorrow for "kal/tomorrow".' },
    max_fee: { type: ['integer', 'null'], description: 'Maximum fee in rupees if they gave a budget.' },
    gender: { type: ['string', 'null'], enum: ['female', 'male', null], description: 'Only if they asked for a lady/female or male doctor.' },
    city: { type: ['string', 'null'] },
    name: { type: ['string', 'null'], description: 'A doctor name if they asked for a specific doctor.' },
    sort: { type: ['string', 'null'], enum: ['rating', 'fee_asc', 'experience', 'soonest', null], description: 'cheapest → fee_asc; most experienced → experience; earliest/now → soonest.' },
    reply: { type: 'string', description: 'One short spoken-style sentence back to the person in THEIR language and script, saying what you are searching for. No medical advice.' },
    reply_language: { type: 'string' },
  }, required: ['emergency', 'medical_system', 'specialization', 'symptoms', 'language', 'consult_type', 'available', 'max_fee', 'gender', 'city', 'name', 'sort', 'reply', 'reply_language'] },
};

async function limit(userId: string) {
  try {
    const key = `voice-search:${userId}:${new Date().toISOString().slice(0, 13)}`;
    const n = await redis.incr(key); if (n === 1) await redis.expire(key, 3700);
    if (n > 40) throw new AppError(429, 'TOO_MANY', 'Too many searches in a short time. Try again in a few minutes, or use the filters.');
  } catch (e) { if (e instanceof AppError) throw e; }
}

router.post('/', async (req, res, next) => {
  const t0 = Date.now();
  try {
    const text = String(req.body?.text || '').trim().slice(0, 600);
    if (text.length < 2) throw new AppError(400, 'MISSING_FIELDS', 'Say or type what you need.');
    await limit(req.user!.sub);
    if (EMERGENCY.test(text)) {
      sendSuccess(res, { emergency: true, emergency_reason: 'Possible emergency described', reply: 'This could be an emergency. Call 112 now or go to the nearest hospital.', doctors: [], filters: {}, relaxed: [] });
      return;
    }
    const r = await structured<any>({
      system: `You help patients in India find a doctor on Deemona Doctors (online consultations; systems: allopathy, homeopathy, ayurveda, yoga, naturopathy, unani). The text may be speech-to-text in any Indian language or Hinglish, with recognition errors — interpret sensibly. Extract only what the person actually asked for; leave other filters null. Today is ${new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)} (IST).`,
      tool: PARSE_TOOL, maxTokens: 600, content: [{ type: 'text', text }],
    });
    const f = r.data;
    query(`INSERT INTO veda_usage (user_id, endpoint, model, ok, emergency, emergency_reason, tools, input_tokens, output_tokens, latency_ms) VALUES ($1,'voice_search',$2,TRUE,$3,$4,'doctor_search_query',$5,$6,$7)`,
      [req.user!.sub, r.model, !!f.emergency, f.emergency ? String(f.emergency_reason || '').slice(0, 300) : null, r.usage.input, r.usage.output, Date.now() - t0]).catch(() => {});
    if (f.emergency) { sendSuccess(res, { emergency: true, emergency_reason: f.emergency_reason, reply: 'This could be an emergency. Call 112 now or go to the nearest hospital.', doctors: [], filters: {}, relaxed: [] }); return; }

    const filters: Record<string, any> = {
      medical_system: SYSTEMS.includes(f.medical_system) ? f.medical_system : undefined, specialization: f.specialization || undefined,
      language: LANGS.includes(f.language) ? f.language : undefined, consult_type: ['video', 'audio', 'chat'].includes(f.consult_type) ? f.consult_type : undefined,
      available: ['today', 'tomorrow', 'week'].includes(f.available) ? f.available : undefined, max_fee: Number(f.max_fee) > 0 ? Math.round(Number(f.max_fee)) * 100 : undefined, // fees are stored in paise
      gender: ['female', 'male'].includes(f.gender) ? f.gender : undefined, city: f.city || undefined, q: f.name || undefined,
      sort: ['rating', 'fee_asc', 'experience', 'soonest'].includes(f.sort) ? f.sort : f.available ? 'soonest' : undefined,
    };
    for (const k of Object.keys(filters)) if (filters[k] === undefined || filters[k] === null || filters[k] === '') delete filters[k];

    // Run the normal search; if nothing matches, loosen the least important filters first.
    const ORDER: [string, string][] = [['city', 'any city'], ['max_fee', 'any fee'], ['available', 'any day'], ['gender', 'any gender'], ['consult_type', 'any consultation type'], ['specialization', 'general doctors too'], ['language', 'any language']];
    const relaxed: string[] = [];
    let used = { ...filters };
    let found = await DoctorsService.search({ query: { ...used, limit: '6', page: '1' } } as any);
    for (const [k, label] of ORDER) {
      if (found.rows.length) break;
      if (used[k] === undefined) continue;
      delete used[k]; relaxed.push(label);
      found = await DoctorsService.search({ query: { ...used, limit: '6', page: '1' } } as any);
    }
    sendSuccess(res, { emergency: false, reply: f.reply, reply_language: f.reply_language, symptoms: f.symptoms || [], filters, used, relaxed, total: found.total, doctors: found.rows });
  } catch (e) { next(e); }
});

export default router;
