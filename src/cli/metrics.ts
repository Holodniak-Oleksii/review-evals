import {
  aggregateByRules,
  aggregateLogistic,
  extractFeatures,
  trainLogistic,
  type Dataset,
  type GradeResult,
  type Recommendation,
  type TrainingExample,
  type Weights,
} from '../core';

export interface LabeledItem {
  group: string;
  recommendation: Recommendation;
  results: GradeResult[];
  label: 0 | 1;
}

export interface Scores {
  precision: number;
  recall: number;
  f1: number;
  accuracy: number;
  brier: number;
  accepted: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

export interface CalibrationBin {
  from: number;
  to: number;
  count: number;
  meanScore: number | null;
  correctShare: number | null;
}

export type Validation = 'leave-one-pr-out' | 'leave-one-out';

export interface VariantReport {
  name: string;
  scores: Scores;
  calibration: CalibrationBin[];
}

export interface MetricsReport {
  items: number;
  correct: number;
  incorrect: number;
  groups: number;
  validation: Validation;
  threshold: number;
  l2: number;
  variants: VariantReport[];
}

export interface MetricsOptions {
  l2?: number;
  threshold?: number;
}

const LLM_JUDGE = 'llm-judge';
const NEUTRAL = 0.5;
const MIN_GROUPS = 3;

export function labeledItems(dataset: Dataset): LabeledItem[] {
  const items: LabeledItem[] = [];
  for (const item of dataset.items) {
    if (item.results === null || (item.label !== 'correct' && item.label !== 'incorrect')) continue;
    items.push({
      group: `${item.repo}#${item.pullNumber}`,
      recommendation: item.recommendation,
      results: item.results,
      label: item.label === 'correct' ? 1 : 0,
    });
  }
  return items;
}

export function computeScores(probabilities: readonly number[], labels: readonly (0 | 1)[], threshold = 0.5): Scores {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let squared = 0;
  probabilities.forEach((p, i) => {
    const y = labels[i] ?? 0;
    const accepted = p >= threshold;
    if (accepted && y === 1) tp++;
    else if (accepted) fp++;
    else if (y === 1) fn++;
    else tn++;
    squared += (p - y) ** 2;
  });

  const n = probabilities.length;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    precision,
    recall,
    f1: ratio(2 * precision * recall, precision + recall),
    accuracy: ratio(tp + tn, n),
    brier: ratio(squared, n),
    accepted: tp + fp,
    tp,
    fp,
    fn,
    tn,
  };
}

export function calibrationBins(probabilities: readonly number[], labels: readonly (0 | 1)[], bins = 5): CalibrationBin[] {
  const sums = Array.from({ length: bins }, () => ({ count: 0, score: 0, correct: 0 }));
  probabilities.forEach((p, i) => {
    const index = Math.min(bins - 1, Math.max(0, Math.floor(p * bins)));
    const bin = sums[index];
    if (!bin) return;
    bin.count++;
    bin.score += p;
    bin.correct += labels[i] ?? 0;
  });
  return sums.map((bin, i) => ({
    from: i / bins,
    to: (i + 1) / bins,
    count: bin.count,
    meanScore: bin.count ? bin.score / bin.count : null,
    correctShare: bin.count ? bin.correct / bin.count : null,
  }));
}

export function evaluateMetrics(dataset: Dataset, options: MetricsOptions = {}): MetricsReport {
  const l2 = options.l2 ?? 1;
  const threshold = options.threshold ?? 0.5;
  const items = labeledItems(dataset);
  if (items.length === 0) throw new Error('Немає розмічених прикладів (correct або incorrect) з результатами.');

  const labels = items.map((item) => item.label);
  const groups = new Set(items.map((item) => item.group)).size;
  const validation: Validation = groups >= MIN_GROUPS ? 'leave-one-pr-out' : 'leave-one-out';

  const candidates: [string, number[]][] = [
    ['Прийняття всіх', items.map(() => 1)],
    ['Лише llm-judge', items.map(judgeScore)],
    ['Агрегатор правил', items.map((item) => aggregateByRules(item).score)],
    [
      'Правила без llm-judge',
      items.map((item) => aggregateByRules({ ...item, results: item.results.filter((r) => r.grader !== LLM_JUDGE) }).score),
    ],
    ['Логістична регресія', crossValidate(items, validation, l2)],
  ];

  return {
    items: items.length,
    correct: labels.filter((y) => y === 1).length,
    incorrect: labels.filter((y) => y === 0).length,
    groups,
    validation,
    threshold,
    l2,
    variants: candidates.map(([name, probabilities]) => ({
      name,
      scores: computeScores(probabilities, labels, threshold),
      calibration: calibrationBins(probabilities, labels),
    })),
  };
}

export function renderMetrics(report: MetricsReport): string {
  const validation = report.validation === 'leave-one-pr-out' ? 'leave-one-PR-out' : 'leave-one-out';
  const lines = [
    `Прикладів: ${report.items} (correct ${report.correct}, incorrect ${report.incorrect}), PR: ${report.groups}, ` +
      `перевірка: ${validation}, поріг ${report.threshold}.`,
    '',
    '| Варіант | Precision | Recall | F1 | Accuracy | Brier | Прийнято |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.variants.map(({ name, scores: s }) =>
      `| ${name} | ${fixed(s.precision)} | ${fixed(s.recall)} | ${fixed(s.f1)} | ${fixed(s.accuracy)} | ` +
        `${fixed(s.brier)} | ${s.accepted} |`,
    ),
  ];

  for (const variant of report.variants) {
    lines.push(
      '',
      `Калібрування: ${variant.name}`,
      '',
      '| Інтервал | Прикладів | Середня оцінка | Частка correct |',
      '| --- | --- | --- | --- |',
      ...variant.calibration.map((bin, i, all) => {
        const close = i === all.length - 1 ? ']' : ')';
        return `| [${bin.from.toFixed(1)}; ${bin.to.toFixed(1)}${close} | ${bin.count} | ${optional(bin.meanScore)} | ${optional(bin.correctShare)} |`;
      }),
    );
  }
  return lines.join('\n');
}

function judgeScore(item: LabeledItem): number {
  const judge = item.results.find((result) => result.grader === LLM_JUDGE);
  return judge && judge.status !== 'skip' ? judge.score : NEUTRAL;
}

function crossValidate(items: readonly LabeledItem[], validation: Validation, l2: number): number[] {
  const folds = items.map((item, i) => (validation === 'leave-one-pr-out' ? item.group : String(i)));
  const examples: TrainingExample[] = items.map((item) => ({ features: extractFeatures(item), label: item.label }));
  const models = new Map<string, Weights | null>();
  for (const fold of new Set(folds)) {
    const training = examples.filter((_, i) => folds[i] !== fold);
    models.set(fold, training.length ? trainLogistic(training, { l2 }).weights : null);
  }

  return items.map((item, i) => {
    const weights = models.get(folds[i] ?? '');
    return weights ? aggregateLogistic(item, weights).score : NEUTRAL;
  });
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function fixed(value: number): string {
  return value.toFixed(3);
}

function optional(value: number | null): string {
  return value === null ? '—' : fixed(value);
}
