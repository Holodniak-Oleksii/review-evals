import { describe, expect, it } from 'vitest';
import { calibrationBins, computeScores, evaluateMetrics, labeledItems, renderMetrics } from '../src/cli/metrics';
import type { Dataset, DatasetItem, GradeResult } from '../src/core';
import { makeRecommendation } from './helpers';

const grade = (grader: string, status: GradeResult['status'], score = status === 'pass' ? 1 : 0): GradeResult => ({
  grader,
  status,
  score,
  evidence: '',
});

const item = (
  id: number,
  label: DatasetItem['label'],
  results: GradeResult[] | null,
  pullNumber = 1,
): DatasetItem => ({
  id: `o/r#${pullNumber}/${id}`,
  repo: 'o/r',
  pullNumber,
  recommendation: makeRecommendation({ id: String(id) }),
  results,
  label,
  note: '',
});

describe('метрики якості', () => {
  it('бере лише correct/incorrect з результатами і групує за PR', () => {
    const dataset: Dataset = {
      version: 1,
      items: [
        item(1, 'correct', [grade('typecheck', 'pass')], 1),
        item(2, 'incorrect', [grade('typecheck', 'fail')], 2),
        item(3, 'unclear', [grade('typecheck', 'pass')]),
        item(4, null, [grade('typecheck', 'pass')]),
        item(5, 'correct', null),
      ],
    };
    const items = labeledItems(dataset);

    expect(items.map((i) => [i.group, i.label])).toEqual([
      ['o/r#1', 1],
      ['o/r#2', 0],
    ]);
  });

  it('рахує precision, recall, F1, accuracy і Brier', () => {
    const scores = computeScores([0.9, 0.8, 0.3, 0.6, 0.1], [1, 0, 1, 1, 0]);

    expect(scores).toMatchObject({ tp: 2, fp: 1, fn: 1, tn: 1, accepted: 3 });
    expect(scores.precision).toBeCloseTo(2 / 3);
    expect(scores.recall).toBeCloseTo(2 / 3);
    expect(scores.f1).toBeCloseTo(2 / 3);
    expect(scores.accuracy).toBeCloseTo(0.6);
    expect(scores.brier).toBeCloseTo((0.01 + 0.64 + 0.49 + 0.16 + 0.01) / 5);
  });

  it('ділення на нуль дає 0', () => {
    expect(computeScores([0.1, 0.2], [0, 0])).toMatchObject({ precision: 0, recall: 0, f1: 0, accepted: 0, tn: 2 });
    expect(computeScores([], [])).toMatchObject({ accuracy: 0, brier: 0 });
  });

  it('ділить [0;1] на інтервали однакової ширини, 1 потрапляє в останній', () => {
    const bins = calibrationBins([0, 0.1, 0.5, 1, 1], [0, 1, 1, 1, 0]);

    expect(bins).toHaveLength(5);
    expect(bins[0]).toMatchObject({ from: 0, to: 0.2, count: 2, meanScore: 0.05, correctShare: 0.5 });
    expect(bins[1]).toMatchObject({ count: 0, meanScore: null, correctShare: null });
    expect(bins[2]).toMatchObject({ count: 1, meanScore: 0.5, correctShare: 1 });
    expect(bins[4]).toMatchObject({ from: 0.8, to: 1, count: 2, meanScore: 1, correctShare: 0.5 });
  });

  it('порівнює п’ять варіантів з leave-one-PR-out', () => {
    const items = Array.from({ length: 12 }, (_, i) => {
      const correct = i % 2 === 1;
      return item(
        i,
        correct ? 'correct' : 'incorrect',
        [grade('typecheck', correct ? 'pass' : 'fail'), grade('llm-judge', correct ? 'pass' : 'fail', correct ? 0.8 : 0.3)],
        (i % 3) + 1,
      );
    });
    const report = evaluateMetrics({ version: 1, items });

    expect(report).toMatchObject({ items: 12, correct: 6, incorrect: 6, groups: 3, validation: 'leave-one-pr-out' });
    expect(report.variants.map((v) => v.name)).toEqual([
      'Прийняття всіх',
      'Лише llm-judge',
      'Агрегатор правил',
      'Правила без llm-judge',
      'Логістична регресія',
    ]);
    const [all, judge, rules, withoutJudge, logistic] = report.variants;
    expect(all?.scores).toMatchObject({ accepted: 12, precision: 0.5, recall: 1 });
    expect(judge?.scores.accuracy).toBe(1);
    expect(rules?.scores.accuracy).toBe(1);
    expect(withoutJudge?.scores.accuracy).toBe(1);
    expect(logistic?.scores.accuracy).toBe(1);
    expect(logistic?.calibration).toHaveLength(5);
  });

  it('llm-judge зі skip дає 0.5, менше трьох PR — leave-one-out', () => {
    const report = evaluateMetrics({
      version: 1,
      items: [item(1, 'correct', [grade('llm-judge', 'skip')]), item(2, 'incorrect', [grade('typecheck', 'fail')])],
    });

    expect(report.validation).toBe('leave-one-out');
    expect(report.variants[1]?.calibration[2]).toMatchObject({ count: 2, meanScore: 0.5 });
  });

  it('без розмічених прикладів — помилка', () => {
    expect(() => evaluateMetrics({ version: 1, items: [item(1, null, [grade('typecheck', 'pass')])] })).toThrow(
      'Немає розмічених прикладів (correct або incorrect) з результатами.',
    );
  });

  it('друкує зведення і таблицю', () => {
    const report = evaluateMetrics({
      version: 1,
      items: [item(1, 'correct', [grade('typecheck', 'pass')]), item(2, 'incorrect', [grade('typecheck', 'fail')])],
    });
    const text = renderMetrics(report);

    expect(text).toContain('Прикладів: 2 (correct 1, incorrect 1), PR: 1, перевірка: leave-one-out, поріг 0.5.');
    expect(text).toContain('| Варіант | Precision | Recall | F1 | Accuracy | Brier | Прийнято |');
    expect(text).toContain('| Прийняття всіх | 0.500 | 1.000 | 0.667 | 0.500 | 0.500 | 2 |');
    expect(text).toContain('| [0.8; 1.0] |');
  });
});
