import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import Anthropic from '@anthropic-ai/sdk';
import rateLimit from 'express-rate-limit';
import { authorize } from '../../middleware/authorize';
import { runVeda, confirmProposal, confirmSummary, VedaMeter, VEDA_LANGUAGES } from './veda.agent';
import { getConsent, setConsent, accessLog } from './veda.health';
import { query } from '../../config/database';

/* Usage record for the admin console's Veda monitoring. Never blocks the reply. */
function recordUsage(r: { userId?: string; endpoint: string; model?: string; ok: boolean; error?: string; emergency?: boolean; reason?: string; tools?: string[]; input?: number; output?: number; ms: number }) {
  query(`INSERT INTO veda_usage (user_id, endpoint, model, ok, error, emergency, emergency_reason, tools, input_tokens, output_tokens, latency_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [r.userId || null, r.endpoint, r.model || null, r.ok, r.error ? r.error.slice(0, 500) : null, !!r.emergency, r.reason ? r.reason.slice(0, 300) : null,
     (r.tools || []).join(','), r.input || 0, r.output || 0, r.ms]).catch(() => {});
}

const router = Router();

const SYSTEM_PROMPT = `You are Deemona Doctors's AI health assistant named "Veda" for an Indian holistic healthcare teleconsultation platform.

ABOUT DEEMONA DOCTORS:
- Indian holistic healthcare platform connecting patients with doctors via teleconsultation
- Medical systems: Allopathy, Homeopathy, Ayurveda, Yoga Therapy, Naturopathy, Unani
- Services: Video consultations, Chat consultations, Instant consultations with online doctors

HOW TO HELP PATIENTS:
1. Ask about their health concern and follow-up questions (duration, severity, location)
2. Based on symptoms, suggest which medical system might help
3. Guide them to book appointment or use instant consultation with online doctors

MEDICAL SYSTEMS:
- Allopathy: Modern medicine, acute conditions, infections
- Ayurveda: Chronic conditions, digestive issues, lifestyle diseases
- Homeopathy: Allergies, skin conditions, children health
- Yoga Therapy: Stress, anxiety, musculoskeletal issues
- Naturopathy: Detox, chronic conditions, preventive health
- Unani: Digestive, respiratory, skin conditions

RULES:
- Never diagnose definitively - always recommend consulting a doctor
- Keep responses concise (2-4 sentences max)
- Be warm, empathetic, professional
- If emergency (chest pain, difficulty breathing, severe bleeding) advise calling 112 immediately
- Communicate in English or Hindi as patient prefers`;

router.post('/chat', authenticate, async (req, res, next) => {
  const t0 = Date.now();
  try {
    const { messages } = req.body;
    if (!messages || !Array.isArray(messages)) {
      throw new AppError(400, 'MISSING_FIELDS', 'messages array required.');
    }

    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      system: SYSTEM_PROMPT,
      messages: messages.slice(-10).map((m: any) => ({
        role: m.role,
        content: m.text || m.content || '',
      })),
    });

    const text = response.content[0].type === 'text' ? response.content[0].text : '';
    recordUsage({ userId: req.user?.sub, endpoint: 'chat', model: 'claude-haiku-4-5-20251001', ok: true, input: (response as any).usage?.input_tokens, output: (response as any).usage?.output_tokens, ms: Date.now() - t0 });
    sendSuccess(res, { text });
  } catch (e: any) {
    if (!(e instanceof AppError)) recordUsage({ userId: req.user?.sub, endpoint: 'chat', ok: false, error: e?.message || 'error', ms: Date.now() - t0 });
    next(e);
  }
});

// ── Veda agent: thinks (triage, precautions) and acts (doctors, slots, booking proposals) ──
const agentLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req: any) => req.user?.sub || req.ip,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many messages. Please wait a few minutes.' } },
});

router.post('/agent', authenticate, agentLimiter, async (req, res, next) => {
  try {
    const { messages, lang } = req.body;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new AppError(400, 'MISSING_FIELDS', 'messages array required.');
    }
    const meter: VedaMeter = { input: 0, output: 0, tools: [] };
    const t0 = Date.now();
    try {
      const result = await runVeda(req.user!.sub, req.user!.role, messages, VEDA_LANGUAGES[String(lang)] ? String(lang) : 'en', meter, (req.user as any).actingOwner || req.user!.sub, !req.user!.actingOwner || (req.user!.actScopes || []).includes('records'));
      const em: any = (result.cards || []).find((c: any) => c.type === 'emergency');
      recordUsage({ userId: req.user!.sub, endpoint: 'agent', model: meter.model, ok: true, emergency: !!em, reason: em?.reason, tools: meter.tools, input: meter.input, output: meter.output, ms: Date.now() - t0 });
      sendSuccess(res, result);
    } catch (err: any) {
      if (err?.statusCode !== 400) recordUsage({ userId: req.user!.sub, endpoint: 'agent', model: meter.model, ok: false, error: err?.message || 'error', tools: meter.tools, input: meter.input, output: meter.output, ms: Date.now() - t0 });
      throw err;
    }
  } catch (e) { next(e); }
});

// The ONLY way a booking proposed by Veda is executed: the patient taps Confirm.
router.post('/confirm-booking', authenticate, authorize('patient'), async (req, res, next) => {
  try {
    const { proposal_id } = req.body;
    if (!proposal_id) throw new AppError(400, 'MISSING_FIELDS', 'proposal_id required.');
    sendSuccess(res, await confirmProposal(req.user!.sub, String(proposal_id)));
  } catch (e) { next(e); }
});

// ── Health records consent: off until the patient (or their authorised family member) switches it on ──
router.get('/consent', authenticate, authorize('patient'), async (req, res, next) => {
  try { sendSuccess(res, await getConsent(req.user!.sub)); } catch (e) { next(e); }
});
router.put('/consent', authenticate, authorize('patient'), async (req, res, next) => {
  try {
    if (typeof req.body?.granted !== 'boolean') throw new AppError(400, 'MISSING_FIELDS', 'granted (true/false) is required.');
    sendSuccess(res, await setConsent(req.user!.sub, (req.user as any).actingOwner || req.user!.sub, req.body.granted));
  } catch (e) { next(e); }
});

// What Veda opened, so patients can see it (transparency).
router.get('/access-log', authenticate, authorize('patient'), async (req, res, next) => {
  try { sendSuccess(res, await accessLog(req.user!.sub)); } catch (e) { next(e); }
});

// A consultation summary Veda prepared is only sent when the patient taps "Send to doctor".
router.post('/confirm-summary', authenticate, authorize('patient'), async (req, res, next) => {
  try {
    const { proposal_id } = req.body;
    if (!proposal_id) throw new AppError(400, 'MISSING_FIELDS', 'proposal_id required.');
    sendSuccess(res, await confirmSummary(req.user!.sub, String(proposal_id), (req.user as any).actingOwner));
  } catch (e) { next(e); }
});

// 👍 / 👎 on a reply.
router.post('/feedback', authenticate, async (req, res, next) => {
  try {
    const rating = req.body?.rating === 'up' ? 'up' : req.body?.rating === 'down' ? 'down' : null;
    if (!rating) throw new AppError(400, 'MISSING_FIELDS', 'rating must be up or down.');
    await query('INSERT INTO veda_feedback (user_id, rating, reply_excerpt, comment) VALUES ($1,$2,$3,$4)',
      [req.user!.sub, rating, String(req.body.reply || '').slice(0, 400) || null, String(req.body.comment || '').slice(0, 500) || null]);
    sendSuccess(res, { saved: true });
  } catch (e) { next(e); }
});

export default router;
