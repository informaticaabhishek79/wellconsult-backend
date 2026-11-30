import { queryOne } from '../../config/database';

/* ──────────────────────────────────────────────────────────────────────────
   Scope of practice per medical system.
   • What a practitioner of each system is called (shown to patients).
   • Which councils register them.
   • What they may put on a prescription on Deemona.
   Stored in platform_settings('practice_rules') so admins can review and change
   it; these defaults apply until they do.
   ────────────────────────────────────────────────────────────────────────── */

export type ItemKind = 'medicine' | 'therapy' | 'diet' | 'exercise' | 'advice' | 'test';

export type PracticeRule = {
  title: string;                 // shown to patients
  medical_practitioner: boolean; // a registered medical practitioner (vs therapist)
  councils: string[];            // who registers them
  can_prescribe_medicines: boolean;
  allowed_kinds: ItemKind[];
  block_allopathic: boolean;     // refuse modern-medicine drugs on this system's prescriptions
  note: string;                  // plain-language scope, shown to doctors and patients
};

export const DEFAULT_RULES: Record<string, PracticeRule> = {
  allopathy: {
    title: 'Registered Medical Practitioner (MBBS / MD)', medical_practitioner: true,
    councils: ['National Medical Commission', 'State Medical Council'],
    can_prescribe_medicines: true, allowed_kinds: ['medicine', 'test', 'diet', 'exercise', 'advice'], block_allopathic: false,
    note: 'Modern medicine. Can prescribe medicines and order tests.',
  },
  ayurveda: {
    title: 'Registered Ayurveda Practitioner (BAMS)', medical_practitioner: true,
    councils: ['National Commission for Indian System of Medicine', 'State Board of Indian Medicine'],
    can_prescribe_medicines: true, allowed_kinds: ['medicine', 'therapy', 'diet', 'exercise', 'test', 'advice'], block_allopathic: true,
    note: 'Ayurvedic medicines and therapies only — no modern (allopathic) drugs.',
  },
  unani: {
    title: 'Registered Unani Practitioner (BUMS)', medical_practitioner: true,
    councils: ['National Commission for Indian System of Medicine', 'State Board of Unani Medicine'],
    can_prescribe_medicines: true, allowed_kinds: ['medicine', 'therapy', 'diet', 'exercise', 'test', 'advice'], block_allopathic: true,
    note: 'Unani medicines and regimens only — no modern (allopathic) drugs.',
  },
  homeopathy: {
    title: 'Registered Homoeopathic Practitioner (BHMS)', medical_practitioner: true,
    councils: ['National Commission for Homoeopathy', 'State Homoeopathy Council'],
    can_prescribe_medicines: true, allowed_kinds: ['medicine', 'diet', 'exercise', 'test', 'advice'], block_allopathic: true,
    note: 'Homoeopathic remedies only — no modern (allopathic) drugs.',
  },
  yoga: {
    title: 'Yoga Therapist (not a medical doctor)', medical_practitioner: false,
    councils: ['Yoga Certification Board', 'Recognised yoga therapy institution'],
    can_prescribe_medicines: false, allowed_kinds: ['therapy', 'exercise', 'diet', 'advice'], block_allopathic: true,
    note: 'Yoga and breathing practices, lifestyle and diet advice. Cannot prescribe medicines or diagnose disease.',
  },
  naturopathy: {
    title: 'Naturopathy Practitioner', medical_practitioner: false,
    councils: ['State Naturopathy / AYUSH board', 'Recognised BNYS institution'],
    can_prescribe_medicines: false, allowed_kinds: ['therapy', 'diet', 'exercise', 'advice'], block_allopathic: true,
    note: 'Diet, hydrotherapy, fasting and lifestyle plans. No medicine prescriptions on Deemona.',
  },
};

/* Common modern-medicine drugs (generic names). Matched on whole words, case-insensitive. */
const ALLOPATHIC = [
  'paracetamol', 'acetaminophen', 'ibuprofen', 'diclofenac', 'aceclofenac', 'naproxen', 'aspirin', 'nimesulide', 'tramadol', 'mefenamic',
  'amoxicillin', 'amoxycillin', 'clavulanate', 'azithromycin', 'ciprofloxacin', 'levofloxacin', 'ofloxacin', 'doxycycline', 'cefixime', 'cefuroxime',
  'ceftriaxone', 'cephalexin', 'metronidazole', 'tinidazole', 'nitrofurantoin', 'clarithromycin', 'linezolid', 'cotrimoxazole', 'norfloxacin',
  'omeprazole', 'pantoprazole', 'rabeprazole', 'esomeprazole', 'ranitidine', 'famotidine', 'domperidone', 'ondansetron', 'loperamide',
  'metformin', 'glimepiride', 'gliclazide', 'sitagliptin', 'vildagliptin', 'dapagliflozin', 'empagliflozin', 'insulin', 'pioglitazone',
  'amlodipine', 'telmisartan', 'losartan', 'olmesartan', 'atenolol', 'metoprolol', 'ramipril', 'enalapril', 'hydrochlorothiazide', 'furosemide',
  'atorvastatin', 'rosuvastatin', 'clopidogrel', 'warfarin', 'apixaban', 'rivaroxaban',
  'cetirizine', 'levocetirizine', 'fexofenadine', 'loratadine', 'montelukast', 'chlorpheniramine', 'salbutamol', 'albuterol', 'budesonide',
  'prednisolone', 'prednisone', 'dexamethasone', 'methylprednisolone', 'hydrocortisone', 'betamethasone',
  'levothyroxine', 'thyroxine', 'carbimazole', 'alprazolam', 'clonazepam', 'diazepam', 'lorazepam', 'zolpidem', 'sertraline', 'escitalopram',
  'fluoxetine', 'amitriptyline', 'gabapentin', 'pregabalin', 'sildenafil', 'tadalafil', 'ivermectin', 'albendazole', 'fluconazole', 'itraconazole',
  'acyclovir', 'valacyclovir', 'oseltamivir', 'hydroxychloroquine', 'chloroquine', 'methotrexate', 'folic acid', 'iron sucrose', 'vitamin d3 injection',
];
const ALLO_RE = new RegExp(`\\b(${ALLOPATHIC.map(w => w.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');

export async function practiceRules(): Promise<Record<string, PracticeRule>> {
  const row = await queryOne<{ value: any }>(`SELECT value FROM platform_settings WHERE key='practice_rules'`).catch(() => null);
  const saved = row?.value && typeof row.value === 'object' ? row.value : {};
  const out: Record<string, PracticeRule> = {};
  for (const [k, v] of Object.entries(DEFAULT_RULES)) out[k] = { ...v, ...(saved[k] || {}) };
  return out;
}

export async function ruleFor(system?: string | null): Promise<PracticeRule> {
  const rules = await practiceRules();
  return rules[String(system || '').toLowerCase()] || rules.allopathy;
}

export type RxItem = { kind?: string; medicine_name?: string; [k: string]: any };

/** Returns a reason the prescription breaks this system's scope, or null if it is fine. */
export function scopeProblem(system: string, rule: PracticeRule, items: RxItem[]): string | null {
  const label = system ? system[0].toUpperCase() + system.slice(1) : 'This system';
  for (const it of items) {
    const kind = (it.kind || 'medicine') as ItemKind;
    if (!rule.allowed_kinds.includes(kind)) {
      return kind === 'medicine'
        ? `${label} practitioners can't prescribe medicines on Deemona. Add the plan as therapy, diet, exercise or advice instead.`
        : `"${kind}" items aren't allowed on ${label} prescriptions.`;
    }
    if (kind === 'medicine' && rule.block_allopathic && ALLO_RE.test(String(it.medicine_name || ''))) {
      const m = String(it.medicine_name).match(ALLO_RE)?.[1];
      return `${m} is a modern (allopathic) medicine. ${label} practitioners can only prescribe ${label.toLowerCase()} medicines on Deemona.`;
    }
  }
  return null;
}
