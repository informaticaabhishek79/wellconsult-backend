/* Common lab tests: one canonical key per test, the names labs print it under,
   a typical adult reference range (used only when the report prints none), and
   critical limits that call for prompt clinical attention.
   Ranges vary by lab, age, sex and method; the report's own range always wins. */

export type Biomarker = {
  key: string; name: string; group: string; unit: string;
  aliases: string[];
  low?: number; high?: number;          // typical adult range (fallback only)
  critLow?: number; critHigh?: number;  // seek care the same day
  soonLow?: number; soonHigh?: number;  // see a doctor within days
  lowerIsBetter?: boolean;
};

export const BIOMARKERS: Biomarker[] = [
  // Blood count
  { key: 'hb', name: 'Haemoglobin', group: 'Blood count', unit: 'g/dL', aliases: ['hemoglobin', 'haemoglobin', 'hb', 'hgb'], low: 12, high: 17, critLow: 7, soonLow: 9, critHigh: 20 },
  { key: 'wbc', name: 'White blood cells', group: 'Blood count', unit: '/µL', aliases: ['total leucocyte count', 'total leukocyte count', 'tlc', 'wbc', 'white blood cell count', 'wbc count', 'total wbc count'], low: 4000, high: 11000, critLow: 2000, critHigh: 30000, soonHigh: 20000 },
  { key: 'platelets', name: 'Platelets', group: 'Blood count', unit: '/µL', aliases: ['platelet count', 'platelets', 'plt'], low: 150000, high: 450000, critLow: 50000, soonLow: 100000, critHigh: 1000000 },
  { key: 'rbc', name: 'Red blood cells', group: 'Blood count', unit: 'million/µL', aliases: ['rbc count', 'red blood cell count', 'rbc', 'total rbc count'], low: 4.0, high: 6.0 },
  { key: 'hct', name: 'Haematocrit (PCV)', group: 'Blood count', unit: '%', aliases: ['hematocrit', 'haematocrit', 'pcv', 'packed cell volume', 'hct'], low: 36, high: 50 },
  { key: 'mcv', name: 'MCV', group: 'Blood count', unit: 'fL', aliases: ['mcv', 'mean corpuscular volume'], low: 80, high: 100 },
  { key: 'esr', name: 'ESR', group: 'Inflammation', unit: 'mm/hr', aliases: ['esr', 'erythrocyte sedimentation rate'], high: 20, lowerIsBetter: true },
  { key: 'crp', name: 'CRP', group: 'Inflammation', unit: 'mg/L', aliases: ['crp', 'c-reactive protein', 'c reactive protein', 'hs-crp', 'hscrp'], high: 5, lowerIsBetter: true },
  // Sugar
  { key: 'glucose_fasting', name: 'Fasting blood sugar', group: 'Blood sugar', unit: 'mg/dL', aliases: ['fasting blood sugar', 'fbs', 'fasting glucose', 'glucose fasting', 'fasting plasma glucose', 'fpg', 'blood sugar fasting', 'glucose (fasting)'], low: 70, high: 100, critLow: 54, critHigh: 400, soonHigh: 250 },
  { key: 'glucose_pp', name: 'Post-meal blood sugar', group: 'Blood sugar', unit: 'mg/dL', aliases: ['post prandial blood sugar', 'ppbs', 'pp glucose', 'postprandial glucose', 'glucose pp', 'blood sugar pp', 'glucose (pp)', 'post prandial glucose'], low: 70, high: 140, critLow: 54, critHigh: 400, soonHigh: 300 },
  { key: 'glucose_random', name: 'Random blood sugar', group: 'Blood sugar', unit: 'mg/dL', aliases: ['random blood sugar', 'rbs', 'random glucose', 'glucose random', 'blood glucose'], low: 70, high: 140, critLow: 54, critHigh: 400, soonHigh: 300 },
  { key: 'hba1c', name: 'HbA1c', group: 'Blood sugar', unit: '%', aliases: ['hba1c', 'glycated haemoglobin', 'glycated hemoglobin', 'glycosylated haemoglobin', 'glycosylated hemoglobin', 'a1c'], high: 5.7, soonHigh: 10, lowerIsBetter: true },
  // Lipids
  { key: 'chol_total', name: 'Total cholesterol', group: 'Cholesterol', unit: 'mg/dL', aliases: ['total cholesterol', 'cholesterol total', 'serum cholesterol', 'cholesterol'], high: 200, lowerIsBetter: true },
  { key: 'ldl', name: 'LDL cholesterol', group: 'Cholesterol', unit: 'mg/dL', aliases: ['ldl', 'ldl cholesterol', 'ldl-c', 'ldl cholesterol direct', 'low density lipoprotein'], high: 100, lowerIsBetter: true },
  { key: 'hdl', name: 'HDL cholesterol', group: 'Cholesterol', unit: 'mg/dL', aliases: ['hdl', 'hdl cholesterol', 'hdl-c', 'high density lipoprotein'], low: 40 },
  { key: 'tg', name: 'Triglycerides', group: 'Cholesterol', unit: 'mg/dL', aliases: ['triglycerides', 'tg', 'serum triglycerides'], high: 150, soonHigh: 1000, lowerIsBetter: true },
  // Kidney
  { key: 'creatinine', name: 'Creatinine', group: 'Kidney', unit: 'mg/dL', aliases: ['creatinine', 'serum creatinine', 's. creatinine', 'creatinine serum'], low: 0.6, high: 1.3, soonHigh: 2.5, critHigh: 5 },
  { key: 'urea', name: 'Urea', group: 'Kidney', unit: 'mg/dL', aliases: ['urea', 'blood urea', 'serum urea'], low: 15, high: 45, soonHigh: 100 },
  { key: 'bun', name: 'BUN', group: 'Kidney', unit: 'mg/dL', aliases: ['bun', 'blood urea nitrogen'], low: 7, high: 20, soonHigh: 50 },
  { key: 'egfr', name: 'eGFR', group: 'Kidney', unit: 'mL/min/1.73m²', aliases: ['egfr', 'estimated gfr', 'gfr'], low: 90, soonLow: 30, critLow: 15 },
  { key: 'uric_acid', name: 'Uric acid', group: 'Kidney', unit: 'mg/dL', aliases: ['uric acid', 'serum uric acid'], low: 3.5, high: 7.2 },
  // Electrolytes
  { key: 'sodium', name: 'Sodium', group: 'Electrolytes', unit: 'mmol/L', aliases: ['sodium', 'na', 'serum sodium', 'na+'], low: 135, high: 145, critLow: 125, critHigh: 155, soonLow: 130 },
  { key: 'potassium', name: 'Potassium', group: 'Electrolytes', unit: 'mmol/L', aliases: ['potassium', 'k', 'serum potassium', 'k+'], low: 3.5, high: 5.1, critLow: 2.8, critHigh: 6.0, soonHigh: 5.5 },
  { key: 'chloride', name: 'Chloride', group: 'Electrolytes', unit: 'mmol/L', aliases: ['chloride', 'cl', 'serum chloride'], low: 98, high: 107 },
  { key: 'calcium', name: 'Calcium', group: 'Electrolytes', unit: 'mg/dL', aliases: ['calcium', 'serum calcium', 'total calcium', 'ca'], low: 8.5, high: 10.5, critLow: 7, critHigh: 12 },
  // Liver
  { key: 'alt', name: 'ALT (SGPT)', group: 'Liver', unit: 'U/L', aliases: ['sgpt', 'alt', 'alanine aminotransferase', 'alt (sgpt)', 'sgpt (alt)'], high: 45, soonHigh: 300, lowerIsBetter: true },
  { key: 'ast', name: 'AST (SGOT)', group: 'Liver', unit: 'U/L', aliases: ['sgot', 'ast', 'aspartate aminotransferase', 'ast (sgot)', 'sgot (ast)'], high: 40, soonHigh: 300, lowerIsBetter: true },
  { key: 'alp', name: 'Alkaline phosphatase', group: 'Liver', unit: 'U/L', aliases: ['alkaline phosphatase', 'alp', 'sap'], low: 40, high: 130 },
  { key: 'bili_total', name: 'Total bilirubin', group: 'Liver', unit: 'mg/dL', aliases: ['total bilirubin', 'bilirubin total', 'serum bilirubin', 'bilirubin'], high: 1.2, soonHigh: 3, critHigh: 10, lowerIsBetter: true },
  { key: 'bili_direct', name: 'Direct bilirubin', group: 'Liver', unit: 'mg/dL', aliases: ['direct bilirubin', 'bilirubin direct', 'conjugated bilirubin'], high: 0.3, lowerIsBetter: true },
  { key: 'albumin', name: 'Albumin', group: 'Liver', unit: 'g/dL', aliases: ['albumin', 'serum albumin'], low: 3.5, high: 5.0, soonLow: 2.5 },
  // Thyroid
  { key: 'tsh', name: 'TSH', group: 'Thyroid', unit: 'µIU/mL', aliases: ['tsh', 'thyroid stimulating hormone', 'tsh ultrasensitive', 'ultrasensitive tsh', 's.tsh'], low: 0.4, high: 4.5, soonHigh: 20, soonLow: 0.1 },
  { key: 't3', name: 'T3', group: 'Thyroid', unit: 'ng/dL', aliases: ['t3', 'total t3', 'triiodothyronine', 't3 total'], low: 80, high: 200 },
  { key: 't4', name: 'T4', group: 'Thyroid', unit: 'µg/dL', aliases: ['t4', 'total t4', 'thyroxine', 't4 total'], low: 5, high: 12 },
  { key: 'ft4', name: 'Free T4', group: 'Thyroid', unit: 'ng/dL', aliases: ['free t4', 'ft4', 'free thyroxine'], low: 0.8, high: 1.8 },
  // Vitamins and iron
  { key: 'vit_d', name: 'Vitamin D', group: 'Vitamins & iron', unit: 'ng/mL', aliases: ['vitamin d', '25-oh vitamin d', '25 hydroxy vitamin d', 'vitamin d3', 'vitamin d total', '25(oh) vitamin d'], low: 30, high: 100, soonLow: 10 },
  { key: 'vit_b12', name: 'Vitamin B12', group: 'Vitamins & iron', unit: 'pg/mL', aliases: ['vitamin b12', 'b12', 'cyanocobalamin', 'vit b12'], low: 200, high: 900 },
  { key: 'ferritin', name: 'Ferritin', group: 'Vitamins & iron', unit: 'ng/mL', aliases: ['ferritin', 'serum ferritin'], low: 15, high: 300 },
  { key: 'iron', name: 'Serum iron', group: 'Vitamins & iron', unit: 'µg/dL', aliases: ['iron', 'serum iron'], low: 60, high: 170 },
];

const norm = (s: string) => String(s || '').toLowerCase().replace(/\(.*?\)/g, m => (/(sgpt|sgot|alt|ast|pp|fasting|oh|pcv)/.test(m) ? m : '')).replace(/[^a-z0-9+() ]+/g, ' ').replace(/\s+/g, ' ').trim();
const INDEX = new Map<string, Biomarker>();
for (const b of BIOMARKERS) for (const a of [b.name, ...b.aliases]) INDEX.set(norm(a), b);

/** Finds the canonical test for a printed name, or null when it isn't a test we track. */
export function matchBiomarker(name: string): Biomarker | null {
  const n = norm(name);
  if (INDEX.has(n)) return INDEX.get(n)!;
  const bare = n.replace(/\s*\(.*\)\s*/g, ' ').replace(/\b(serum|blood|plasma|level|levels|test|s)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (INDEX.has(bare)) return INDEX.get(bare)!;
  return null;
}
export const biomarkerByKey = (k: string) => BIOMARKERS.find(b => b.key === k) || null;

export type Escalation = 'none' | 'routine' | 'soon' | 'urgent';
export const ESC_RANK: Record<Escalation, number> = { none: 0, routine: 1, soon: 2, urgent: 3 };

/** Flag a value against the printed range (preferred) or the typical range, and decide escalation from fixed limits. */
export function assess(b: Biomarker | null, value: number | null, refLow: number | null, refHigh: number | null) {
  if (value == null || !Number.isFinite(value)) return { flag: 'unknown' as const, escalation: 'none' as Escalation, reason: null as string | null };
  const lo = refLow ?? b?.low ?? null, hi = refHigh ?? b?.high ?? null;
  const flag = lo != null && value < lo ? 'low' : hi != null && value > hi ? 'high' : lo != null || hi != null ? 'normal' : 'unknown';
  let escalation: Escalation = flag === 'low' || flag === 'high' ? 'routine' : 'none';
  let reason: string | null = null;
  if (b) {
    if (b.critLow != null && value < b.critLow) { escalation = 'urgent'; reason = `${b.name} ${value} ${b.unit} is very low`; }
    else if (b.critHigh != null && value > b.critHigh) { escalation = 'urgent'; reason = `${b.name} ${value} ${b.unit} is very high`; }
    else if (b.soonLow != null && value < b.soonLow) { escalation = 'soon'; reason = `${b.name} ${value} ${b.unit} is well below the usual range`; }
    else if (b.soonHigh != null && value > b.soonHigh) { escalation = 'soon'; reason = `${b.name} ${value} ${b.unit} is well above the usual range`; }
  }
  return { flag, escalation, reason };
}

/** Typical targets used for condition tracking when the doctor hasn't set one. */
export const CONDITION_LINKS: Record<string, { label: string; markers: string[]; vitals: string[]; targets: Record<string, string> }> = {
  diabetes: { label: 'Diabetes', markers: ['hba1c', 'glucose_fasting', 'glucose_pp', 'creatinine', 'egfr', 'ldl'], vitals: ['sugar', 'bp', 'weight'], targets: { hba1c: '< 7%', glucose_fasting: '80–130 mg/dL', bp: '< 130/80' } },
  hypertension: { label: 'High blood pressure', markers: ['creatinine', 'egfr', 'potassium', 'sodium', 'ldl'], vitals: ['bp', 'weight', 'pulse'], targets: { bp: '< 130/80' } },
  thyroid: { label: 'Thyroid disorder', markers: ['tsh', 'ft4', 't3', 't4'], vitals: ['weight', 'pulse'], targets: { tsh: 'within the lab range' } },
  cholesterol: { label: 'High cholesterol', markers: ['ldl', 'hdl', 'tg', 'chol_total', 'alt'], vitals: ['weight'], targets: { ldl: '< 100 mg/dL' } },
  kidney: { label: 'Kidney disease', markers: ['creatinine', 'egfr', 'urea', 'potassium', 'hb'], vitals: ['bp', 'weight'], targets: { bp: '< 130/80' } },
  anaemia: { label: 'Anaemia', markers: ['hb', 'ferritin', 'iron', 'vit_b12', 'mcv'], vitals: [], targets: { hb: 'within the lab range' } },
  liver: { label: 'Liver disease', markers: ['alt', 'ast', 'bili_total', 'albumin', 'alp'], vitals: ['weight'], targets: {} },
  asthma: { label: 'Asthma / COPD', markers: [], vitals: ['spo2', 'pulse'], targets: { spo2: '≥ 94%' } },
  heart: { label: 'Heart disease', markers: ['ldl', 'hdl', 'tg', 'potassium', 'creatinine'], vitals: ['bp', 'pulse', 'weight'], targets: { bp: '< 130/80', ldl: '< 70 mg/dL' } },
  obesity: { label: 'Weight management', markers: ['hba1c', 'ldl', 'tg', 'alt'], vitals: ['weight', 'bp'], targets: {} },
  pcos: { label: 'PCOS', markers: ['hba1c', 'glucose_fasting', 'tg', 'tsh'], vitals: ['weight'], targets: {} },
  vitd: { label: 'Vitamin D deficiency', markers: ['vit_d', 'calcium'], vitals: [], targets: { vit_d: '30–100 ng/mL' } },
};

/** Maps a free-text condition to a known condition key, if any. */
export function conditionKey(name: string): string | null {
  const n = String(name || '').toLowerCase();
  const rules: [RegExp, string][] = [
    [/diabet|madhumeh|prameha|sugar/, 'diabetes'], [/hypertens|high blood pressure|\bbp\b|blood pressure/, 'hypertension'],
    [/thyroid|hypothyroid|hyperthyroid/, 'thyroid'], [/cholesterol|lipid|dyslipid/, 'cholesterol'],
    [/kidney|renal|ckd/, 'kidney'], [/an(a)?emia|low h(a)?emoglobin/, 'anaemia'], [/liver|fatty liver|hepat/, 'liver'],
    [/asthma|copd/, 'asthma'], [/heart|cardiac|coronary|angina/, 'heart'], [/obes|overweight|weight/, 'obesity'],
    [/pcos|pcod/, 'pcos'], [/vitamin d/, 'vitd'],
  ];
  for (const [re, k] of rules) if (re.test(n)) return k;
  return null;
}
